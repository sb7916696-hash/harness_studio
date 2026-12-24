/**
 * The tools and hook events added for feature parity. Desktop actions run against
 * an injected runner here, so these tests never touch the real mouse or keyboard.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MockProvider, type MockStep } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { HookRunner } from "../src/hooks/runner.js";
import { HOOK_EVENTS, hookMatcherMatches, normalizeHookSettings, type HookConfig } from "../src/hooks/events.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import { modeDefaultEffect, categoryOf } from "../src/permissions/modes.js";
import { bashTool } from "../src/tools/bash.js";
import { bashOutputTool, killShellTool, shutdownBackgroundShells } from "../src/tools/background-shells.js";
import { createComputerTool, createDesktopRunner, describeDesktopFailure, parseKeyCombo, scaleToRgba, toScreenPoint, type DesktopNative, type DesktopRunner } from "../src/tools/computer.js";
import { notebookEditTool } from "../src/tools/notebook.js";
import { readTool } from "../src/tools/read.js";
import { parseSearchResults } from "../src/tools/websearch.js";
import { CommandRouter } from "../src/commands/router.js";
import { addMarketplace, installFromMarketplace, listMarketplacePlugins, listPlugins, removeMarketplace } from "../src/plugins/plugins.js";
import type { ToolContext } from "../src/tools/registry.js";

let dir: string;
const ctx = (): ToolContext => ({ workspaceRoot: dir, readFiles: new Map(), signal: new AbortController().signal });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-tools-"));
});

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("background shells", () => {
  it("returns at once, streams output, and reports the exit", async () => {
    const script = path.join(dir, "bg.cjs");
    fs.writeFileSync(script, "console.log('first');setTimeout(()=>{console.log('second')},300)");
    const started = await bashTool.execute({ command: 'node "' + script + '"', run_in_background: true }, ctx());
    const id = /bash_\w+/.exec(started.text)?.[0] as string;
    expect(id).toBeDefined();

    let seen = "";
    await until(async () => {
      const out = await bashOutputTool.execute({ shell_id: id }, ctx());
      seen += out.text;
      return out.text.includes("exited with code 0");
    });
    expect(seen).toContain("first");
    expect(seen).toContain("second");
  }, 30_000);

  it("only returns output once", async () => {
    const started = await bashTool.execute({ command: "echo once", run_in_background: true }, ctx());
    const id = /bash_\w+/.exec(started.text)?.[0] as string;
    await until(async () => (await bashOutputTool.execute({ shell_id: id }, ctx())).text.includes("exited"));
    expect((await bashOutputTool.execute({ shell_id: id }, ctx())).text).toContain("(no new output)");
  }, 30_000);

  it("stops a long-running command", async () => {
    const started = await bashTool.execute({ command: "node -e \"setInterval(()=>{},1000)\"", run_in_background: true }, ctx());
    const id = /bash_\w+/.exec(started.text)?.[0] as string;
    expect((await killShellTool.execute({ shell_id: id }, ctx())).text).toContain("Stopped");
    await until(async () => (await bashOutputTool.execute({ shell_id: id }, ctx())).text.includes("exited"));
    await shutdownBackgroundShells();
  }, 30_000);

  it("a command ended with & goes to the background, and its first words are in the answer", async () => {
    const script = path.join(dir, "amp.cjs");
    fs.writeFileSync(script, "console.log('listening on 5177');setInterval(()=>{},1000)");
    const before = Date.now();
    const started = await bashTool.execute({ command: 'node "' + script + '" &' }, ctx());
    expect(Date.now() - before).toBeLessThan(15_000);
    expect(started.text).toContain("Started in the background");
    expect(started.text).toContain("listening on 5177");
    const id = /bash_\w+/.exec(started.text)?.[0] as string;
    expect((await killShellTool.execute({ shell_id: id }, ctx())).text).toContain("Stopped");
    // One that ends at once says why, instead of looking started.
    const failed = await bashTool.execute({ command: 'node -e "console.error(String.fromCharCode(66,85,83,89));process.exit(3)" &' }, ctx());
    expect(failed.text).toMatch(/exit code [1-9]/);
    expect(failed.isError).toBe(true);
    // "&&" is not "&".
    expect((await bashTool.execute({ command: "echo one" }, ctx())).text).toContain("one");
  }, 30_000);

  it("rejects an unknown shell", async () => {
    expect((await bashOutputTool.execute({ shell_id: "nope" }, ctx())).isError).toBe(true);
  });
});

describe("NotebookEdit", () => {
  const notebook = { cells: [{ id: "a", cell_type: "code", source: "1+1", outputs: [{ x: 1 }], execution_count: 3, metadata: {} }], nbformat: 4 };
  const open = async (): Promise<ToolContext> => {
    fs.writeFileSync(path.join(dir, "n.ipynb"), JSON.stringify(notebook));
    const context = ctx();
    await readTool.execute({ file_path: "n.ipynb" }, context);
    return context;
  };
  const cells = (): Array<{ source: string; outputs?: unknown[]; cell_type: string }> =>
    (JSON.parse(fs.readFileSync(path.join(dir, "n.ipynb"), "utf-8")) as { cells: Array<{ source: string; cell_type: string }> }).cells;

  it("refuses to edit an unread notebook", async () => {
    fs.writeFileSync(path.join(dir, "n.ipynb"), JSON.stringify(notebook));
    expect((await notebookEditTool.execute({ file_path: "n.ipynb", cell_id: "a", new_source: "x" }, ctx())).isError).toBe(true);
  });

  it("replaces a cell and clears its stale output", async () => {
    const context = await open();
    const res = await notebookEditTool.execute({ file_path: "n.ipynb", cell_id: "a", new_source: "2+2" }, context);
    expect(res.isError).toBe(false);
    expect(cells()[0]).toMatchObject({ source: "2+2", outputs: [] });
  });

  it("inserts and deletes", async () => {
    const context = await open();
    await notebookEditTool.execute({ file_path: "n.ipynb", cell_id: "a", new_source: "# note", cell_type: "markdown", edit_mode: "insert" }, context);
    expect(cells().map((c) => c.cell_type)).toEqual(["code", "markdown"]);
    await notebookEditTool.execute({ file_path: "n.ipynb", cell_id: "0", edit_mode: "delete" }, context);
    expect(cells().map((c) => c.cell_type)).toEqual(["markdown"]);
  });

  it("stays inside the workspace", async () => {
    expect((await notebookEditTool.execute({ file_path: "../x.ipynb", cell_id: "a", new_source: "x" }, ctx())).isError).toBe(true);
  });
});

describe("WebSearch parsing", () => {
  it("extracts titles, real links and snippets", () => {
    const html = `
      <div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Example <b>One</b></a>
      <a class="result__snippet" href="#">A <b>snippet</b> here</a></div>
      <div class="result"><a class="result__a" href="https://example.org/b">Two</a></div>`;
    expect(parseSearchResults(html)).toEqual([
      { title: "Example One", url: "https://example.com/a", snippet: "A snippet here" },
      { title: "Two", url: "https://example.org/b", snippet: "" },
    ]);
    expect(parseSearchResults(html, 1)).toHaveLength(1);
  });
});

describe("desktop control", () => {
  it("maps key combinations", () => {
    expect(parseKeyCombo("ctrl+s")).toEqual({ key: "s", modifiers: ["control"] });
    expect(parseKeyCombo("Alt+Tab")).toEqual({ key: "tab", modifiers: ["alt"] });
    expect(parseKeyCombo("ctrl+shift+-")).toEqual({ key: "-", modifiers: ["control", "shift"] });
    expect(parseKeyCombo("f5")).toEqual({ key: "f5", modifiers: [] });
    expect(parseKeyCombo("win")).toEqual({ key: "command", modifiers: [] });
    expect(() => parseKeyCombo("ctrl+notakey")).toThrow(/Unknown key/);
    expect(() => parseKeyCombo("a+b")).toThrow(/Unknown modifier/);
    expect(() => parseKeyCombo("")).toThrow(/No keys/);
  });

  it("converts screenshot pixels back to screen coordinates", () => {
    expect(toScreenPoint(null, 10, 20)).toEqual({ x: 10, y: 20 });
    expect(toScreenPoint({ originX: -100, originY: 0, scaleX: 2, scaleY: 1.5 }, 50, 100)).toEqual({ x: 0, y: 150 });
  });

  it("clicks where the screenshot showed, passing text only as data", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const run: DesktopRunner = async (args) => {
      calls.push(args);
      if (args.action === "screenshot") {
        return { originX: 0, originY: 0, screenW: 2560, screenH: 1440, imageW: 1280, imageH: 720, data: "QQ==" };
      }
      return { ok: true, window: "Test" };
    };
    const tool = createComputerTool({ run, platformSupported: () => true });
    const shot = await tool.execute({ action: "screenshot" }, ctx());
    expect(shot.image?.mediaType).toBe("image/jpeg");
    await tool.execute({ action: "click", x: 100, y: 50 }, ctx());
    expect(calls[1]).toEqual({ action: "click", x: 200, y: 100 });

    const hostile = "'; Remove-Item -Recurse C:\\ #";
    await tool.execute({ action: "type", text: hostile }, ctx());
    expect(calls[2]).toEqual({ action: "type", text: hostile });
  });

  it("refuses input before a screenshot and outside the last one", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const run: DesktopRunner = async (args) => {
      calls.push(args);
      return { originX: 120, originY: 80, screenW: 900, screenH: 500, imageW: 900, imageH: 500, data: "QQ==" };
    };
    const tool = createComputerTool({ run, platformSupported: () => true });
    expect((await tool.execute({ action: "click", x: 1, y: 1 }, ctx())).text).toContain("Take a screenshot first");
    expect(calls).toEqual([]);
    await tool.execute({ action: "screenshot" }, ctx());
    for (const [action, x, y] of [["click", 150, 600], ["drag", 900, 0], ["scroll", -1, 5], ["move", 0, 500]] as const) {
      const out = await tool.execute({ action, x, y, to_x: 1, to_y: 1 }, ctx());
      expect(out.isError).toBe(true);
      expect(out.text).toContain("outside the last screenshot");
    }
    expect(calls.length).toBe(1);
    await tool.execute({ action: "click", x: 899, y: 499 }, ctx());
    expect(calls[1]).toEqual({ action: "click", x: 1019, y: 579 });
  });

  it("explains missing arguments and other platforms", async () => {
    const tool = createComputerTool({ run: async () => ({}), platformSupported: () => true });
    expect((await tool.execute({ action: "click" }, ctx())).text).toContain("needs x and y");
    const elsewhere = createComputerTool({ run: async () => ({}), platformSupported: () => false });
    expect((await elsewhere.execute({ action: "screenshot" }, ctx())).text).toContain("only available on Windows");
  });

  it("explains a block by security software or a missing library plainly", () => {
    const virus = "Operation did not complete successfully because the file contains a virus or potentially unwanted software.";
    expect(describeDesktopFailure(virus)).toContain("security software blocked desktop control");
    expect(describeDesktopFailure("An Application Control policy has blocked this file.")).toContain("security software blocked desktop control");
    expect(describeDesktopFailure("Cannot find module '@nut-tree-fork/libnut-win32'")).toContain("Run npm install");
    expect(describeDesktopFailure("Access denied")).toBe("Access denied");
  });

  function fakeNative(overrides: Partial<DesktopNative> = {}): { native: DesktopNative; calls: string[] } {
    const calls: string[] = [];
    const native: DesktopNative = {
      moveMouse: (x, y) => void calls.push("move " + x + "," + y),
      mouseClick: (button, double) => void calls.push("click " + button + " " + String(double)),
      mouseToggle: (down, button) => void calls.push("toggle " + down + " " + button),
      scrollMouse: (x, y) => void calls.push("scroll " + x + "," + y),
      keyTap: (key, modifier) => void calls.push("key " + key + " " + JSON.stringify(modifier ?? [])),
      typeString: (text) => void calls.push("type " + text),
      unicodeTap: (code) => void calls.push("uni " + code.toString(16)),
      getScreenSize: () => ({ width: 4, height: 2 }),
      getWindows: () => [1, 2, 3, 4],
      getActiveWindow: () => 3,
      getWindowRect: (h) => (h === 2 ? { x: 0, y: 0, width: 0, height: 0 } : { x: 10, y: 20, width: 300, height: 200 }),
      getWindowTitle: (h) => ["", "Hidden helper", "My Editor", "Other"][h - 1] as string,
      focusWindow: (h) => void calls.push("focus " + h),
      screen: { capture: () => ({ width: 4, height: 2, byteWidth: 16, image: new Uint8Array(32) }) },
      ...overrides,
    };
    return { native, calls };
  }

  const liveSignal = (): AbortSignal => new AbortController().signal;

  it("types newlines and tabs as real keys, and every character as data", async () => {
    const { native, calls } = fakeNative();
    await createDesktopRunner(() => native)({ action: "type", text: "a{ENTER}+^%\nb\tc" }, liveSignal());
    expect(calls).toEqual(["type a{ENTER}+^%", "key enter []", "type b", "key tab []", "type c"]);
  });

  it("types other languages and emoji as Unicode, in order", async () => {
    const { native, calls } = fakeNative();
    await createDesktopRunner(() => native)({ action: "type", text: "aé வ😀 b" }, liveSignal());
    expect(calls).toEqual(["type a", "uni e9", "type  ", "uni bb5", "uni d83d", "uni de00", "type  b"]);
  });

  it("stops typing Unicode text part way too", async () => {
    const controller = new AbortController();
    const { native, calls } = fakeNative({
      unicodeTap: (code) => {
        calls.push("uni " + code);
        if (calls.length === 5) controller.abort();
      },
    });
    await expect(createDesktopRunner(() => native)({ action: "type", text: "é".repeat(500) }, controller.signal)).rejects.toThrow();
    expect(calls.length).toBeLessThan(100);
  });

  it("stops typing part way when the user presses Stop", async () => {
    const controller = new AbortController();
    const { native, calls } = fakeNative({
      typeString: (text) => {
        calls.push("type " + text);
        controller.abort();
      },
    });
    const run = createDesktopRunner(() => native)({ action: "type", text: "x".repeat(100) }, controller.signal);
    await expect(run).rejects.toThrow();
    expect(calls.length).toBe(1);
  });

  it("releases the mouse button when a drag is stopped", async () => {
    const controller = new AbortController();
    const { native, calls } = fakeNative({
      mouseToggle: (down, button) => {
        calls.push("toggle " + down + " " + button);
        if (down === "down") controller.abort();
      },
    });
    await expect(createDesktopRunner(() => native)({ action: "drag", x: 0, y: 0, toX: 80, toY: 0 }, controller.signal)).rejects.toThrow();
    expect(calls.at(-1)).toBe("toggle up left");
  });

  it("scrolls in wheel notches and passes key modifiers through", async () => {
    const { native, calls } = fakeNative();
    const run = createDesktopRunner(() => native);
    await run({ action: "scroll", amount: -3, x: 5, y: 6 }, liveSignal());
    await run({ action: "key", key: "s", modifiers: ["control"] }, liveSignal());
    expect(calls).toEqual(["move 5,6", "scroll 0,-360", 'key s ["control"]']);
  });

  it("lists only real windows and reports when focus does not take", async () => {
    const { native } = fakeNative();
    const run = createDesktopRunner(() => native);
    const listed = await run({ action: "windows" }, liveSignal());
    expect(listed.windows).toEqual([
      { title: "My Editor", x: 10, y: 20, width: 300, height: 200 },
      { title: "Other", x: 10, y: 20, width: 300, height: 200 },
    ]);
    expect(listed.foreground).toBe("My Editor");
    expect(await run({ action: "focus", title: "my edi" }, liveSignal())).toEqual({ ok: true, foreground: "My Editor" });
    expect((await run({ action: "focus", title: "other" }, liveSignal())).error).toContain("did not bring that window");
    expect((await run({ action: "focus", title: "nope" }, liveSignal())).error).toContain("No window");
  });

  it("downscales a capture, swaps its colours, and honours the row stride", () => {
    // 2x2 BGRA with 4 bytes of padding per row: blue, red / green, white.
    const image = new Uint8Array([255, 0, 0, 0, 0, 0, 255, 0, 9, 9, 9, 9, 0, 255, 0, 0, 255, 255, 255, 0, 9, 9, 9, 9]);
    const same = scaleToRgba({ width: 2, height: 2, byteWidth: 12, image }, 2, 2);
    expect(Array.from(same.slice(0, 8))).toEqual([0, 0, 255, 255, 255, 0, 0, 255]);
    expect(Array.from(same.slice(8))).toEqual([0, 255, 0, 255, 255, 255, 255, 255]);
    expect(Array.from(scaleToRgba({ width: 2, height: 2, byteWidth: 12, image }, 1, 1))).toEqual([127, 127, 127, 255]);
  });

  it("produces a real JPEG from a capture and maps clicks back through it", async () => {
    const { native, calls } = fakeNative({
      getScreenSize: () => ({ width: 2560, height: 1440 }),
      screen: { capture: (_x, _y, w, h) => ({ width: w as number, height: h as number, byteWidth: (w as number) * 4, image: new Uint8Array((w as number) * (h as number) * 4) }) },
    });
    const tool = createComputerTool({ run: createDesktopRunner(() => native), platformSupported: () => true });
    const shot = await tool.execute({ action: "screenshot" }, ctx());
    expect(shot.text).toContain("Screenshot 1280x720");
    expect(Buffer.from(shot.image?.data64 ?? "", "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    await tool.execute({ action: "click", x: 100, y: 50 }, ctx());
    expect(calls).toEqual(["move 200,100", "click left false"]);
  });

  it("always asks: no mode waives the prompt, and plan mode refuses", () => {
    expect(categoryOf("Computer", false)).toBe("desktop");
    expect(modeDefaultEffect("default", "desktop")).toBe("ask");
    expect(modeDefaultEffect("acceptEdits", "desktop")).toBe("ask");
    expect(modeDefaultEffect("bypass", "desktop")).toBe("ask");
    expect(modeDefaultEffect("plan", "desktop")).toBe("deny");
  });

  it("the Browser counts as web access, not as a file edit", () => {
    expect(categoryOf("Browser", false)).toBe("web");
    expect(modeDefaultEffect("acceptEdits", "web")).toBe("ask");
  });

  it("the engine asks for it even in bypass mode", async () => {
    const engine = new PermissionEngine({ workspaceRoot: dir, mode: "bypass", sessionId: "s", headlessAutoDeny: true });
    const res = await engine.check({ toolName: "Computer", input: { action: "click" }, isReadOnly: false, toolCallId: "c" });
    expect(res.allowed).toBe(false);
  });
});

describe("hook events", () => {
  function marker(event: string): HookConfig {
    return {
      event: event as HookConfig["event"],
      command: process.execPath,
      args: ["-e", "require('fs').appendFileSync('events.log','" + event + "\\n')"],
      timeout: 30,
    };
  }
  const logged = (): string[] => {
    const file = path.join(dir, "events.log");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf-8").trim().split("\n") : [];
  };
  const text = (value: string): MockStep[] => [{ type: "text", chunks: [value] }, { type: "finish", reason: "stop" }];

  function loop(configs: HookConfig[], scripts: MockStep[][], history: never[] = []): AgentLoop {
    const provider = new MockProvider({ scripts });
    return new AgentLoop({
      provider,
      auth: { getSecret: async () => null },
      model: { provider: "mock", id: "m", contextWindow: 128_000, maxOutputTokens: 1000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "config" },
      tools: [],
      systemPrompt: "s",
      workspaceRoot: dir,
      history,
      hooksRunner: new HookRunner({ configs, sessionId: "s", cwd: dir }),
    });
  }

  it("fires SessionStart, UserPromptSubmit and Stop in order", async () => {
    await loop(["SessionStart", "UserPromptSubmit", "Stop"].map(marker), [text("hi")]).run("hello");
    expect(logged()).toEqual(["SessionStart", "UserPromptSubmit", "Stop"]);
  }, 30_000);

  it("accepts the full Claude Code event set", () => {
    // Names and count are the documented contract; a typo here would silently
    // drop a user's hook, so the list is pinned.
    expect([...HOOK_EVENTS]).toEqual([
      "SessionStart", "Setup", "InstructionsLoaded", "ConfigChange", "WorktreeCreate", "WorktreeRemove",
      "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
      "Notification", "Elicitation", "ElicitationResult",
      "PreCompact", "PostCompact", "Stop", "TaskCompleted", "TeammateIdle", "SubagentStart", "SubagentStop",
      "SessionEnd", "PermissionRequest", "PermissionDenied",
    ]);
    expect(new Set(HOOK_EVENTS).size).toBe(HOOK_EVENTS.length);
  });

  it("merges the newer events from both settings shapes", () => {
    const nested = normalizeHookSettings({
      Setup: [{ hooks: [{ type: "command", command: "setup.sh" }] }],
      InstructionsLoaded: [{ hooks: [{ type: "command", command: "instr.sh" }] }],
      ConfigChange: [{ matcher: "settings", hooks: [{ type: "command", command: "cfg.sh" }] }],
      WorktreeCreate: [{ hooks: [{ type: "command", command: "wt.sh" }] }],
      WorktreeRemove: [{ hooks: [{ type: "command", command: "wtr.sh" }] }],
      Elicitation: [{ hooks: [{ type: "command", command: "ask.sh" }] }],
      ElicitationResult: [{ hooks: [{ type: "command", command: "answer.sh" }] }],
      TaskCompleted: [{ matcher: "run", hooks: [{ type: "command", command: "done.sh" }] }],
      TeammateIdle: [{ hooks: [{ type: "command", command: "idle.sh" }] }],
    });
    expect(nested.skipped).toEqual([]);
    expect(nested.hooks.map((h) => h.event)).toEqual([
      "Setup", "InstructionsLoaded", "ConfigChange", "WorktreeCreate", "WorktreeRemove",
      "Elicitation", "ElicitationResult", "TaskCompleted", "TeammateIdle",
    ]);

    // An unknown event is reported, never silently dropped.
    const unknown = normalizeHookSettings({ PrevToolUse: [{ hooks: [{ type: "command", command: "x" }] }] });
    expect(unknown.hooks).toEqual([]);
    expect(unknown.skipped.join("\n")).toContain('"PrevToolUse" is not supported');

    // ...and so is a malformed entry in the flat shape.
    const flat = normalizeHookSettings([{ event: "Stop" }]);
    expect(flat.hooks).toEqual([]);
    expect(flat.skipped.join("\n")).toContain("invalid hook entry");
  }, 30_000);

  it("a UserPromptSubmit hook can block the prompt", async () => {
    const block: HookConfig = { event: "UserPromptSubmit", command: process.execPath, args: ["-e", "console.error('not allowed');process.exit(2)"], timeout: 30 };
    const res = await loop([block], [text("should not run")]).run("hello");
    expect(res.stopReason).toBe("error");
    expect(res.error).toContain("not allowed");
    expect(res.history).toHaveLength(0);
  }, 30_000);

  it("a UserPromptSubmit hook can add context", async () => {
    const add: HookConfig = { event: "UserPromptSubmit", command: process.execPath, args: ["-e", "console.log('extra-context')"], timeout: 30 };
    const res = await loop([add], [text("ok")]).run("hello");
    expect(JSON.stringify(res.history[0])).toContain("extra-context");
  }, 30_000);

  it("a Stop hook can ask for one more pass, but not forever", async () => {
    const stop: HookConfig = { event: "Stop", command: process.execPath, args: ["-e", "console.error('run the tests');process.exit(2)"], timeout: 30 };
    const res = await loop([stop], [text("first"), text("second")]).run("hello");
    expect(res.stopReason).toBe("stop");
    expect(JSON.stringify(res.history)).toContain("run the tests");
    expect(JSON.stringify(res.history)).toContain("second");
  }, 30_000);

  it("reads http hooks and matchers from settings", () => {
    const { hooks } = normalizeHookSettings({
      PostToolUse: [{ matcher: "Write", hooks: [{ type: "http", url: "https://hooks.example/x" }] }],
    });
    expect(hooks[0]).toMatchObject({ event: "PostToolUse", url: "https://hooks.example/x", matcher: "Write" });
    expect(hookMatcherMatches("Write", "Write")).toBe(true);
  });

  it("an http hook posts the event and can block", async () => {
    const http = await import("node:http");
    let body = "";
    const server = http.createServer((req, res) => {
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => res.end(JSON.stringify({ decision: "block", reason: "policy" })));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const runner = new HookRunner({
      configs: [{ event: "PreToolUse", command: "", url: "http://127.0.0.1:" + port + "/", timeout: 10 }],
      sessionId: "s",
      cwd: dir,
    });
    const outcome = await runner.fire("PreToolUse", { toolName: "Bash" });
    server.close();
    expect(outcome.blocked).toBe(true);
    expect(outcome.reason).toBe("policy");
    expect(JSON.parse(body)).toMatchObject({ hook_event_name: "PreToolUse", tool_name: "Bash" });
  });
});

describe("skills as slash commands", () => {
  it("runs /<skill-name> as a prompt that loads the skill", async () => {
    const router = new CommandRouter();
    router.setSkills([{ id: "pack/tidy", name: "tidy", description: "Tidies" }]);
    const outcome = await router.execute("/tidy the utils", dir);
    expect(outcome.kind).toBe("prompt");
    expect(outcome.kind === "prompt" ? outcome.prompt : "").toContain("pack/tidy");
    expect(outcome.kind === "prompt" ? outcome.prompt : "").toContain("the utils");
    expect(router.catalog().some((e) => e.name === "tidy")).toBe(true);
  });

  it("a built-in keeps its name", async () => {
    const router = new CommandRouter();
    router.setSkills([{ id: "help", name: "help", description: "x" }]);
    expect((await router.execute("/help", dir)).kind).toBe("builtin");
  });
});

describe("plugin marketplaces", () => {
  function market(): string {
    const root = path.join(dir, "market");
    fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude-plugin", "marketplace.json"), JSON.stringify({
      name: "demo-market",
      plugins: [
        { name: "with-manifest", source: "./plugins/a", description: "A" },
        { name: "no-manifest", source: "./plugins/b", description: "B", version: "2.0.0" },
        { name: "escapes", source: "../../outside" },
      ],
    }));
    const a = path.join(root, "plugins", "a");
    fs.mkdirSync(path.join(a, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(a, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "with-manifest" }));
    const b = path.join(root, "plugins", "b", "commands");
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(b, "go.md"), "Go\n");
    return root;
  }

  it("adds a marketplace and lists what it offers", () => {
    const home = path.join(dir, "home");
    addMarketplace(home, market());
    expect(listMarketplacePlugins(home).map((p) => p.id)).toContain("with-manifest@demo-market");
    expect(removeMarketplace(home, "demo-market")).toBe(true);
    expect(listMarketplacePlugins(home)).toEqual([]);
  });

  it("installs a plugin, even one whose manifest lives in the marketplace", () => {
    const home = path.join(dir, "home");
    addMarketplace(home, market());
    expect(installFromMarketplace(home, "with-manifest@demo-market").name).toBe("with-manifest");
    const info = installFromMarketplace(home, "no-manifest");
    expect(info).toMatchObject({ name: "no-manifest", version: "2.0.0", commands: 1 });
    expect(listPlugins(home)).toHaveLength(2);
  });

  it("refuses a plugin path that escapes the marketplace", () => {
    const home = path.join(dir, "home");
    addMarketplace(home, market());
    expect(() => installFromMarketplace(home, "escapes@demo-market")).toThrow(/not found/);
    expect(() => installFromMarketplace(home, "missing@demo-market")).toThrow(/No marketplace offers/);
  });

  it("rejects a folder that is not a marketplace", () => {
    expect(() => addMarketplace(path.join(dir, "home"), dir)).toThrow(/Not a marketplace/);
  });
});
