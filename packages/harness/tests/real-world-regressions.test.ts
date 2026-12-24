/**
 * Failures seen in real use: commands that only work in one shell, npm settings
 * reaching the user's projects, a model claiming work it never did, and messages sent
 * while the agent is busy.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelInfo } from "@harness-studio/providers";
import { MockProvider, type MockStep } from "@harness-studio/test-support";
import { sanitizeChildEnv } from "../src/env.js";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import { assembleSystemPrompt } from "../src/prompts/assembly.js";
import { findGitBash, gitBashDescendants, gitBashPs, resolveShell } from "../src/shell.js";
import { bashTool } from "../src/tools/bash.js";
import { readTool } from "../src/tools/read.js";
import { bashOutputTool, killShellTool, shutdownBackgroundShells } from "../src/tools/background-shells.js";
import { writeTool } from "../src/tools/write.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-real-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const ctx = () => ({ workspaceRoot: dir, readFiles: new Map(), signal: new AbortController().signal });
const model = (over: Partial<ModelInfo> = {}): ModelInfo => ({
  provider: "mock" as ModelInfo["provider"],
  id: "m",
  contextWindow: 100_000,
  maxOutputTokens: 1000,
  supportsVision: false,
  supportsTools: true,
  supportsThinking: false,
  source: "config",
  ...over,
});

function loopWith(scripts: MockStep[][], over: { drain?: () => string[]; model?: ModelInfo; depth?: number } = {}) {
  const provider = new MockProvider({ scripts });
  const loop = new AgentLoop({
    provider,
    auth: { getSecret: async () => null },
    model: over.model ?? model(),
    tools: [writeTool, readTool],
    systemPrompt: "s",
    workspaceRoot: dir,
    permissions: new PermissionEngine({ workspaceRoot: dir, mode: "bypass", sessionId: "s" }),
    depth: over.depth ?? 0,
    mode: "bypass",
    ...(over.drain !== undefined ? { drainQueuedMessages: over.drain } : {}),
  });
  return { loop, provider };
}

const say = (text: string): MockStep[] => [{ type: "text", chunks: [text] }, { type: "finish", reason: "stop" }];
const write = (file: string): MockStep[] => [{ type: "tool", name: "Write", input: { file_path: file, content: "hi" } }, { type: "finish", reason: "tool_use" }];
const textsOf = (history: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }>, role: string) =>
  history.filter((m) => m.role === role).flatMap((m) => m.blocks.flatMap((b) => (b.kind === "text" ? [b.text ?? ""] : [])));

describe("the shell", () => {
  it("runs the commands models actually write, in the workspace", async () => {
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    const run = (command: string) => bashTool.execute({ command }, ctx());
    if (resolveShell().kind === "git-bash" || resolveShell().kind === "sh") {
      expect((await run("ls")).text).toContain("a.txt");
      expect((await run("tail -n 1 a.txt")).text).toBe("two");
      expect((await run("cat a.txt | head -n 1")).text).toBe("one");
      expect((await run("mkdir -p x/y && rm -rf x && ls")).text).toBe("a.txt");
      expect((await run("echo $((2+3))")).text).toBe("5");
    }
    expect((await run('node -p "2+3"')).text).toBe("5");
    expect((await run('node -p "process.cwd()"')).text.toLowerCase()).toBe(fs.realpathSync(dir).toLowerCase());
  });

  it("tells the model the shell it really has", () => {
    const prompt = assembleSystemPrompt({ workspaceRoot: dir, userHome: dir }).systemPrompt;
    expect(prompt).toContain(resolveShell().label);
    expect(prompt).toContain(resolveShell().guidance);
    expect(prompt).toContain(dir);
    expect(bashTool.description).toContain(resolveShell().guidance);
    expect(prompt).not.toContain("powershell.exe");
  });

  it("never picks the WSL launcher, and finds Git Bash from its usual place", () => {
    const seen: string[] = [];
    const found = findGitBash({ ProgramFiles: "C:\\PF" }, (p) => {
      seen.push(p);
      return p === "C:\\PF\\Git\\bin\\bash.exe";
    });
    expect(found).toBe("C:\\PF\\Git\\bin\\bash.exe");
    expect(seen.some((p) => /system32/i.test(p))).toBe(false);
    expect(findGitBash({ THEVEL_GIT_BASH_PATH: "D:\\g\\bash.exe" }, (p) => p === "D:\\g\\bash.exe")).toBe("D:\\g\\bash.exe");
  });

  it("Stop ends a compound command at once, with everything it started", async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 500);
    const marker = path.join(dir, "late.txt").replace(/\\/g, "/");
    const res = await bashTool.execute(
      { command: '(sleep 6; echo late > "' + marker + '") & sleep 30 && echo TOO_LATE' },
      { ...ctx(), signal: controller.signal },
    );
    expect(Date.now() - started).toBeLessThan(5500);
    expect(res.text).not.toContain("TOO_LATE");
    await new Promise((r) => setTimeout(r, 6500 - (Date.now() - started)));
    expect(fs.existsSync(marker)).toBe(false);
  }, 20_000);

  it("reads Git Bash's process table, whose parents Windows can't see", () => {
    const table = [
      "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND",
      "      100       1     100        500  ?         197609 19:00:39 /usr/bin/bash",
      "      101     100     100        601  ?         197609 19:00:39 /usr/bin/sleep",
      "      102     101     100        602  ?         197609 19:00:39 /c/node/node",
      "      200       1     200        900  ?         197609 19:00:39 /usr/bin/bash",
      "S     201     200     200        901  ?         197609 19:00:39 /usr/bin/sleep",
    ].join("\n");
    expect(gitBashDescendants(table, new Set([400, 500]))).toEqual([601, 602]);
    expect(gitBashDescendants(table, new Set([1]))).toEqual([]);
    expect(gitBashPs("C:\\Git\\bin\\bash.exe")).toBe("C:\\Git\\usr\\bin\\ps.exe");
    expect(gitBashPs("C:\\Git\\usr\\bin\\bash.exe")).toBe("C:\\Git\\usr\\bin\\ps.exe");
  });

  it("explains a working folder that doesn't exist, and stays inside the workspace", async () => {
    expect((await bashTool.execute({ command: "ls", cwd: "missing" }, ctx())).text).toContain("does not exist");
    expect((await bashTool.execute({ command: "ls", cwd: ".." }, ctx())).text).toContain("escapes");
    // A sibling whose name merely starts the same isn't inside it.
    expect((await bashTool.execute({ command: "ls", cwd: dir + "-sibling" }, ctx())).text).toContain("escapes");
  });

  it("a background server starts, is read, and stops with everything it started", async () => {
    const script = path.join(dir, "server.js");
    fs.writeFileSync(script, "console.log('listening');setInterval(()=>{},1000)");
    const started = await bashTool.execute({ command: "node server.js", run_in_background: true }, ctx());
    const id = /bash_\w+/.exec(started.text)?.[0] as string;
    let output = "";
    for (let i = 0; i < 40 && !output.includes("listening"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      output += (await bashOutputTool.execute({ shell_id: id }, ctx())).text;
    }
    expect(output).toContain("listening");
    expect((await killShellTool.execute({ shell_id: id }, ctx())).text).toContain("Stopped");
    let status = "";
    for (let i = 0; i < 40 && !status.includes("exited"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await bashOutputTool.execute({ shell_id: id }, ctx())).text;
    }
    expect(status).toContain("exited");
  }, 20_000);
});

describe("closing the app", () => {
  it("stops programs still running in the background", async () => {
    const beat = path.join(dir, "beat.txt");
    fs.writeFileSync(path.join(dir, "server.js"), "let n=0;setInterval(()=>require('fs').writeFileSync('beat.txt',String(++n)),50)");
    await bashTool.execute({ command: "node server.js", run_in_background: true }, ctx());
    for (let i = 0; i < 100 && !fs.existsSync(beat); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(beat)).toBe(true);
    await shutdownBackgroundShells();
    await new Promise((r) => setTimeout(r, 300));
    const stopped = fs.readFileSync(beat, "utf-8");
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.readFileSync(beat, "utf-8")).toBe(stopped);
  }, 20_000);
});

describe("npm's own settings", () => {
  it("don't reach the user's projects, or npm install would skip native builds", () => {
    const env = sanitizeChildEnv({ env: { npm_config_ignore_scripts: "true", NPM_CONFIG_PREFIX: "x", npm_lifecycle_event: "start", INIT_CWD: "c", PATH: "p", NODE_ENV: "dev" } });
    expect(env).toEqual({ PATH: "p", NODE_ENV: "dev" });
  });
});

describe("a model claiming work it didn't do", () => {
  it("is told to do it, and then really does", async () => {
    const { loop, provider } = loopWith([say("I've created the file notes.txt for you."), write("notes.txt"), say("Created notes.txt.")]);
    const res = await loop.run("make notes.txt");
    expect(fs.existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(provider.requests.length).toBe(3);
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("you have not called any tool");
    expect(res.stopReason).toBe("stop");
  });

  it("if it still doesn't, it gets the tools as text, and only then the user is told, in a note the model never sees", async () => {
    const { loop, provider } = loopWith([say("Done! I've created everything."), say("Yes, I have created it."), say("I have created it, really.")]);
    const res = await loop.run("make notes.txt");
    expect(provider.requests.length).toBe(3);
    expect(provider.requests[1]?.tools?.length).toBeGreaterThan(0);
    expect(provider.requests[2]?.tools).toEqual([]);
    expect(provider.requests[2]?.system).toContain("- Write(file_path: string, content: string)");
    const replies = textsOf(res.history as never, "assistant");
    expect(replies.at(-1)).toContain("nothing on your computer changed");
    // One more turn, and the note stays out of what the model is sent.
    const again = loopWith([say("ok")]);
    again.loop.history = res.history;
    await again.loop.run("thanks");
    expect(JSON.stringify(again.provider.requests[0]?.messages)).not.toContain("Note from Harness-Studio");
  });

  it("runs a tool call written out as text, and tells the model what was missing in it", async () => {
    const { loop, provider } = loopWith([say('```json\n{"tool":"Write","arguments":{"file_path":"a"}}\n```'), write("a.txt"), say("ok")]);
    await loop.run("make a file");
    expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(true);
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("Invalid input for Write");
  });

  it("leaves ordinary answers alone", async () => {
    for (const reply of ["Hello! How can I help?", "Python is a programming language.", "A hash map stores keys and values."]) {
      const { loop, provider } = loopWith([say(reply)]);
      const res = await loop.run("question");
      expect(provider.requests.length).toBe(1);
      expect(textsOf(res.history as never, "assistant")).toEqual([reply]);
    }
  });

  it("doesn't second-guess a run that did use tools", async () => {
    const { loop, provider } = loopWith([write("a.txt"), say("I've created a.txt.")]);
    await loop.run("make a file");
    expect(provider.requests.length).toBe(2);
  });

  it("a model that can't call tools writes commands, and the harness does the work", async () => {
    const { loop, provider } = loopWith([say('I will save it.\n<tool_call>{"name": "Write", "arguments": {"file_path": "a.txt", "content": "hi"}}</tool_call>'), say("Saved.")], { model: model({ supportsTools: false }) });
    await loop.run("make a file");
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf-8")).toBe("hi");
    expect(provider.requests[0]?.tools).toEqual([]);
    expect(provider.requests[0]?.system).toContain("# Using tools");
    // What it did and what came of it go back to it as text: such a service refuses tool messages.
    const sent = provider.requests[1]!.messages;
    expect(sent.flatMap((m) => m.blocks.map((b) => b.kind))).toEqual(["text", "text", "text", "text"]);
    expect(JSON.stringify(sent)).toContain("RESULT (ok)");
  });
});

describe("a request too large for the service", () => {
  const tooLarge: MockStep[] = [{ type: "error", detail: "Request too large for model on tokens per minute (TPM): Limit 8000, Requested 8427" }];

  const big = (file: string): MockStep[] => [{ type: "tool", name: "Write", input: { file_path: file, content: "x".repeat(24_000) } }, { type: "finish", reason: "tool_use" }];

  it("shrinks the conversation and carries on", async () => {
    const { loop, provider } = loopWith([big("a.txt"), big("b.txt"), big("c.txt"), tooLarge, write("d.txt"), say("Done.")]);
    const res = await loop.run("make four files");
    expect(res.stopReason).toBe("stop");
    expect(fs.existsSync(path.join(dir, "d.txt"))).toBe(true);
    const sizes = provider.requests.map((r) => r.messages.length);
    expect(sizes[4]).toBeLessThan(sizes[3] as number);
  });

  it("reports the error if shrinking doesn't help", async () => {
    const { loop, provider } = loopWith([big("a.txt"), big("b.txt"), big("c.txt"), big("d.txt"), tooLarge, tooLarge, tooLarge, say("never")]);
    const res = await loop.run("make files");
    expect(res.stopReason).toBe("error");
    expect(provider.requests.length).toBe(7);
  });
});

describe("a service that rejects a made-up tool name", () => {
  const rejected: MockStep[] = [{ type: "error", detail: "Tool call validation failed: attempted to call tool 'glob' which was not in request.tools" }];

  it("doesn't end the run: the model is told the real names and carries on", async () => {
    const { loop, provider } = loopWith([rejected, write("a.txt"), say("Done.")]);
    const res = await loop.run("make a file");
    expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(true);
    expect(res.stopReason).toBe("stop");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("Tool names must match exactly");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("Write");
  });

  it("only counts failures in a row, so a long job survives occasional slips", async () => {
    const { loop } = loopWith([rejected, rejected, write("a.txt"), rejected, rejected, write("b.txt"), rejected, rejected, say("Done.")]);
    const res = await loop.run("make files");
    expect(res.stopReason).toBe("stop");
    expect(fs.existsSync(path.join(dir, "b.txt"))).toBe(true);
  });

  it("moves the model to text commands if it keeps doing it, and shows the error if even that is rejected", async () => {
    const saved = loopWith([rejected, rejected, rejected, rejected, say('<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"hi"}}</tool_call>'), say("Saved.")]);
    expect((await saved.loop.run("make a file")).stopReason).toBe("stop");
    expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(true);
    const { loop, provider } = loopWith([rejected, rejected, rejected, rejected, rejected, say("never")]);
    const res = await loop.run("make a file");
    expect(res.stopReason).toBe("error");
    expect(provider.requests.length).toBe(5);
  });

  it("offers the tools as text when the service has no tool calls at all", async () => {
    const none: MockStep[] = [{ type: "error", detail: "HTTP 400: this model does not support tools" }];
    const { loop, provider } = loopWith([none, say('<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"hi"}}</tool_call>'), say("Saved.")]);
    await loop.run("make a file");
    expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(true);
    expect(provider.requests.map((r) => (r.tools ?? []).length > 0)).toEqual([true, false, false]);
  });
});

describe("messages sent while the agent is working", () => {
  it("are read at the next step, in order, without stopping the work", async () => {
    const queue = ["also make b.txt"];
    let drains = 0;
    const { loop, provider } = loopWith([write("a.txt"), write("b.txt"), say("Both done.")], {
      drain: () => (++drains === 2 ? queue.splice(0) : []),
    });
    await loop.run("make a.txt");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("also make b.txt");
    expect(fs.existsSync(path.join(dir, "b.txt"))).toBe(true);
    // The tool result comes before the new message, as providers require.
    const kinds = provider.requests[1]?.messages.map((m) => m.blocks[0]?.kind);
    expect(kinds).toEqual(["text", "tool_use", "tool_result", "text"]);
  });

  it("sent during the last step, keep the run going instead of being lost", async () => {
    const queue = ["one more thing"];
    let drains = 0;
    const { loop, provider } = loopWith([say("First answer."), say("Second answer.")], {
      drain: () => (++drains === 2 ? queue.splice(0) : []),
    });
    const res = await loop.run("hello");
    expect(provider.requests.length).toBe(2);
    expect(textsOf(res.history as never, "user")).toEqual(["hello", "one more thing"]);
  });
});

describe("a request that names the files to make", () => {
  it("isn't done while the model has made none of them", async () => {
    const { loop, provider } = loopWith([say("Waiting for work to finish."), write("b.txt"), say("Done.")]);
    await loop.run("create b.txt");
    expect(fs.existsSync(path.join(dir, "b.txt"))).toBe(true);
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("Nothing has been done yet");
  });

  it("names the ones left out once, and takes the reason given for them", async () => {
    const { loop, provider } = loopWith([write("a.txt"), say("All done."), say("b.txt is not needed: a.txt holds everything.")]);
    const res = await loop.run("create a.txt and b.txt");
    expect(res.stopReason).toBe("stop");
    expect(provider.requests.length).toBe(3);
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain("do not exist: b.txt");
  });

  it("finds them in a folder made for the project", async () => {
    const { loop, provider } = loopWith([write("tracker/b.txt"), say("Done.")]);
    await loop.run("create b.txt");
    expect(provider.requests.length).toBe(2);
  });
});

describe("a reply that is only reasoning", () => {
  it("doesn't end the task: the model is told to carry on", async () => {
    const thinkOnly: MockStep[] = [{ type: "thinking", chunks: ["Now create b.txt."] } as MockStep, { type: "finish", reason: "stop" }];
    const { loop, provider } = loopWith([thinkOnly, write("b.txt"), say("Done.")]);
    const res = await loop.run("make b.txt");
    expect(fs.existsSync(path.join(dir, "b.txt"))).toBe(true);
    expect(res.stopReason).toBe("stop");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("reasoning but no answer");
  });
});

describe("a reply that is only reasoning", () => {
  it("doesn't end the task: the model is told to carry on", async () => {
    const thinkOnly: MockStep[] = [{ type: "thinking", chunks: ["Now create b.txt."] } as MockStep, { type: "finish", reason: "stop" }];
    const { loop, provider } = loopWith([thinkOnly, write("b.txt"), say("Done.")]);
    const res = await loop.run("make b.txt");
    expect(fs.existsSync(path.join(dir, "b.txt"))).toBe(true);
    expect(res.stopReason).toBe("stop");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("reasoning but no answer");
  });
});
