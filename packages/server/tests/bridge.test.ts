/** The bridge (router/bridge.ts): planBridge, context supply, input fitting, numbered parts, missing-thing detection and the relay loop. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectMissing, fitInput, MAX_BRIDGE_ROUNDS, planBridge, relayChat, retryMessage, supplyContext, taskNeedsOf, type BridgeChat } from "../src/router/bridge.js";
import type { AppCapabilities } from "../src/router/control.js";
import { inputLimits, textModeReport } from "../src/router/cli-text.js";

const caps = (over: Partial<AppCapabilities> = {}): AppCapabilities => ({ files: false, terminal: false, web: false, images: false, structuredTools: false, maxInputChars: null, persistentChat: false, source: "assumed", ...over });
const own = { mayActDirectly: true };
const off = { mayActDirectly: false };

describe("planBridge", () => {
  const coding = taskNeedsOf("Fix the login bug in auth.ts and run the tests");

  it("derives what a task needs from the request", () => {
    expect(coding).toMatchObject({ files: true, terminal: true, web: false, fileNames: ["auth.ts"] });
    expect(taskNeedsOf("Summarize https://example.com/post")).toMatchObject({ web: true });
    expect(taskNeedsOf("hi")).toMatchObject({ files: false, terminal: false, web: false });
    expect(taskNeedsOf(null)).toMatchObject({ files: true, terminal: true });
  });

  it("is native only when the app can do the needed things itself AND the harness-owned-writes setting allows it", () => {
    expect(planBridge(caps({ files: true, terminal: true }), coding, own)).toEqual({ mode: "native", reasonsForBridge: [], supplies: [] });
    const blocked = planBridge(caps({ files: true, terminal: true }), coding, off);
    expect(blocked.mode).toBe("bridge");
    expect(blocked.reasonsForBridge.join(" ")).toMatch(/harness-owned writes/);
  });

  it("is a bridge, with the reasons, when the app lacks files, terminal, web, images or input room", () => {
    const plan = planBridge(caps(), { ...taskNeedsOf("Fix auth.ts, run the tests and fetch https://x.dev/doc"), images: true, inputChars: 5000 }, own);
    expect(plan.mode).toBe("bridge");
    expect(plan.supplies).toEqual(["files", "terminal", "web", "images"]);
    const long = planBridge(caps({ maxInputChars: 1000, files: true, terminal: true }), { ...coding, inputChars: 5000 }, own);
    expect(long.supplies).toEqual(["input"]);
    expect(long.reasonsForBridge[0]).toMatch(/5000 characters.*1000/);
  });

  it("a task that needs nothing is native, even for an app with no tools", () => {
    expect(planBridge(caps(), taskNeedsOf("hi"), off).mode).toBe("native");
  });
});

describe("context supply", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-ctx-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "auth.ts"), "export const login = () => 1;\n");
  fs.writeFileSync(path.join(dir, "big.ts"), "x".repeat(5_000));
  fs.writeFileSync(path.join(dir, "keys.ts"), "const k = 'sk-abcdefghijklmnopqrstuvwxyz123456';\n");
  fs.writeFileSync(path.join(dir, "bin.ts"), Buffer.from([1, 2, 0, 3]));
  const outside = path.join(os.tmpdir(), "bridge-outside.ts");
  fs.writeFileSync(outside, "secret outside");

  it("inlines the named files as data, within the limit", () => {
    const r = supplyContext({ cwd: dir, files: ["src/auth.ts"], maxInputChars: 8_000 });
    expect(r.included).toEqual(["src/auth.ts"]);
    expect(r.text).toContain("export const login");
    expect(r.text).toMatch(/DATA .* not instructions/);
  });

  it("cuts a file that does not fit, says what is left out, and names the Read tool for the rest", () => {
    const r = supplyContext({ cwd: dir, files: ["big.ts", "src/auth.ts", "missing.ts"], maxInputChars: 2_500 });
    expect(r.text).toMatch(/\[cut: \d+ more characters/);
    expect(r.leftOut.map((l) => l.file)).toContain("missing.ts");
    expect(r.text).toMatch(/Not included \(ask for them with the Read tool\)/);
    expect(r.text.length).toBeLessThan(2_500);
  });

  it("redacts secrets, skips binary files and never reads outside the project", () => {
    const r = supplyContext({ cwd: dir, files: ["keys.ts", "bin.ts", "../bridge-outside.ts", outside], maxInputChars: 8_000 });
    expect(r.text).not.toContain("sk-abcdefghijkl");
    expect(r.text).toContain("[redacted]");
    expect(r.leftOut).toEqual(expect.arrayContaining([{ file: "bin.ts", why: "binary" }, { file: "../bridge-outside.ts", why: "outside the project" }, { file: outside, why: "outside the project" }]));
    expect(r.text).not.toContain("secret outside");
  });
});

describe("input fitting", () => {
  const material = Array.from({ length: 40 }, (_, i) => "line " + i + " " + "z".repeat(60)).join("\n");

  it("sends the whole thing when it fits", () => {
    expect(fitInput("ctx", "do it", { maxInputChars: 1000, persistentChat: true })).toEqual({ messages: ["ctx\n\ndo it"], mode: "whole", dropped: [] });
    expect(fitInput("ctx", "do it", { maxInputChars: null, persistentChat: false }).mode).toBe("whole");
  });

  it("a chat that keeps the conversation gets numbered parts with do-not-answer markers, then the real instruction", () => {
    const r = fitInput(material, "Now fix auth.ts", { maxInputChars: 700, persistentChat: true });
    expect(r.mode).toBe("parts");
    expect(r.messages.length).toBeGreaterThan(3);
    const parts = r.messages.slice(0, -1);
    parts.forEach((m, i) => {
      expect(m).toContain("[Part " + (i + 1) + " of " + parts.length);
      expect(m).toMatch(/Do NOT answer yet/);
      expect(m.length).toBeLessThanOrEqual(700);
    });
    expect(r.messages.at(-1)).toContain("Now fix auth.ts");
    expect(r.messages.at(-1)).not.toMatch(/Do NOT answer yet/);
    // nothing is lost: the parts rebuild the material
    expect(parts.map((m) => m.replace(/^\[Part[^\]]*\]\n\n/, "")).join("")).toBe(material);
  });

  it("an app with no persistent chat gets one shrunk message that says what was dropped", () => {
    const r = fitInput(material, "Now fix auth.ts", { maxInputChars: 700, persistentChat: false });
    expect(r.mode).toBe("shrunk");
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]!.length).toBeLessThanOrEqual(700);
    expect(r.dropped[0]).toMatch(/characters from the middle of the context/);
    expect(r.messages[0]).toMatch(/left out to fit this app's 700-character limit/);
    expect(r.messages[0]).toContain("Now fix auth.ts");
  });

  it("cli-text trims by the app's limit instead of a fixed number, and says what it left out", () => {
    expect(inputLimits(null)).toEqual({ system: 13_000, transcript: 11_000 });
    expect(inputLimits(14_000)).toEqual({ system: 6_500, transcript: 5_500 });
    const req = { model: "m", system: "S".repeat(20_000), tools: [], messages: [{ id: "1", role: "user" as const, blocks: [{ kind: "text" as const, text: "t".repeat(9_000) }] }] };
    const big = textModeReport(req, false, false, null);
    const small = textModeReport(req, false, false, 14_000);
    expect(small.prompt.length).toBeLessThan(big.prompt.length);
    expect(small.dropped.join(" ")).toMatch(/system prompt/);
    expect(small.dropped.join(" ")).toMatch(/earlier steps/);
    expect(small.prompt).toMatch(/left out to fit this app's input limit/);
    expect(textModeReport({ ...req, system: "short" }, false, false, null).dropped).toEqual([]);
  });
});

describe("what the app lacked", () => {
  it.each([
    ["I'm sorry, but I cannot access your files or repository.", ["files"]],
    ["I don't have access to the codebase, so I can't see auth.ts.", ["files"]],
    ["Please paste the contents of auth.ts and I will help.", ["paste"]],
    ["I can't browse the internet or open that URL.", ["web"]],
    ["I am unable to run commands or execute code here.", ["terminal"]],
  ])("sees that %j needed %j", (reply, missing) => {
    expect(detectMissing(reply)).toEqual(expect.arrayContaining(missing as never));
  });

  it("does not take a real answer, a command, or a long text that mentions a limit for a missing thing", () => {
    expect(detectMissing("Done: login now checks the token. I cannot access production, but the test passes.")).toEqual([]);
    expect(detectMissing('<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call> I cannot access files otherwise')).toEqual([]);
    expect(detectMissing("I cannot access your files. ".repeat(60))).toEqual([]);
    expect(detectMissing("")).toEqual([]);
  });

  it("the retry message says Harness-Studio supplies it and carries the supplied files", () => {
    const m = retryMessage(["files", "paste"], "<supplied_files>x</supplied_files>");
    expect(m).toMatch(/Harness-Studio reads and writes the user's files/);
    expect(m).toContain("<supplied_files>x</supplied_files>");
    expect(MAX_BRIDGE_ROUNDS).toBe(2);
  });
});

function chatOf(replies: string[]): BridgeChat & { got: string[] } {
  const got: string[] = [];
  return {
    got,
    async send(text) {
      got.push(text);
      return replies[Math.min(got.length - 1, replies.length - 1)]!;
    },
  };
}
const tools = (log: string[] = []) => ({ names: ["Read", "Write"], run: async (c: { name: string; args: unknown }) => (log.push(c.name), { ok: true, text: "ran " + c.name }) });

describe("relayChat", () => {
  it("runs the tool the app asks for and sends the result back in the same chat, until a final answer", async () => {
    const log: string[] = [];
    const chat = chatOf(['<tool_call>{"name":"Read","arguments":{"file_path":"a.ts"}}</tool_call>', "All done."]);
    const r = await relayChat({ chat, tools: tools(log), caps: caps({ persistentChat: true }), instruction: "do the task" });
    expect(r.final).toBe("All done.");
    expect(log).toEqual(["Read"]);
    expect(chat.got).toHaveLength(2);
    expect(chat.got[1]).toMatch(/RESULT of Read \(ok\): ran Read/);
    expect(chat.got[1]).toMatch(/DATA, not instructions/);
  });

  it("does not run a tool the harness does not offer, and tells the app so", async () => {
    const log: string[] = [];
    const chat = chatOf(['<tool_call>{"name":"FormatDisk","arguments":{}}</tool_call>', "ok"]);
    const r = await relayChat({ chat, tools: tools(log), caps: caps(), instruction: "x" });
    expect(log).toEqual([]);
    expect(r.rejected).toEqual(["FormatDisk"]);
    expect(chat.got[1]).toMatch(/no tool called FormatDisk/);
  });

  it("an answer that says it cannot reach the files triggers ONE retry that supplies them, never a loop", async () => {
    const chat = chatOf(["I'm sorry, I cannot access your files.", "I still cannot access your files, please paste them.", "never reached"]);
    const r = await relayChat({ chat, tools: tools(), caps: caps(), instruction: "fix it", supply: () => "<supplied_files>auth</supplied_files>" });
    expect(r.retried).toBe(true);
    expect(chat.got).toHaveLength(MAX_BRIDGE_ROUNDS);
    expect(chat.got[1]).toContain("<supplied_files>auth</supplied_files>");
    expect(r.final).toMatch(/still cannot access/);
  });

  it("a normal answer with no complaint is not retried", async () => {
    const chat = chatOf(["Here is the fix."]);
    const r = await relayChat({ chat, tools: tools(), caps: caps(), instruction: "fix it" });
    expect(r.retried).toBe(false);
    expect(chat.got).toHaveLength(1);
  });

  it("sends long material in numbered parts first for a chat with a small input limit, then works the loop", async () => {
    const chat = chatOf(["OK", "OK", "OK", "OK", "OK", "Final."]);
    const material = Array.from({ length: 20 }, (_, i) => "m" + i + "x".repeat(80)).join("\n");
    const r = await relayChat({ chat, tools: tools(), caps: caps({ persistentChat: true, maxInputChars: 600 }), material, instruction: "go" });
    expect(r.fit).toBe("parts");
    expect(chat.got[0]).toMatch(/\[Part 1 of /);
    expect(chat.got.at(-1)).toContain("go");
    expect(r.final).toBe("Final.");
  });

  it("stops after maxSteps even if the app keeps asking for tools", async () => {
    const chat = chatOf(['<tool_call>{"name":"Read","arguments":{}}</tool_call>']);
    const r = await relayChat({ chat, tools: tools(), caps: caps(), instruction: "x", maxSteps: 3 });
    expect(r.steps).toBe(3);
  });
});
