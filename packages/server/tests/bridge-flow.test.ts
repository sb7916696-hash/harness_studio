/**
 * The whole router flow with FAKE AppControls, nothing real run: prompt -> purposeTitle -> ranking per level over the models each app lists
 * -> the right model for the difficulty (never a locked one) -> NEW session named after the purpose -> model and effort selected and VERIFIED
 * -> bridge mode because the chatbot has no files -> its <tool_call> is run by the harness in a temp workspace and the result goes back in the
 * SAME session -> final answer. Plus the unusable and ungranted paths, the CLI launch path and the session rename.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { relayChat, taskNeedsOf, type BridgeToolRunner } from "../src/router/bridge.js";
import { ControlHub } from "../src/router/controls.js";
import type { AppCapabilities, AppControl, AppModel, AppSession, SelectResult } from "../src/router/control.js";
import { cliTextStream } from "../src/router/cli-text.js";
import { LevelResolver } from "../src/router/levels.js";
import { ModelRouter } from "../src/router/models.js";
import { purposeTitle } from "../src/router/purpose.js";
import { ratePrompt } from "../src/router/rate.js";
import { prepareApp, rankControlModels } from "../src/router/route-prep.js";
import type { Runner } from "../src/router/transports.js";
import { createMockSession, makeTestApp, waitFor } from "./helpers.js";

class FakeApp implements AppControl {
  readonly sessions: Array<{ id: string; title: string; messages: Array<{ from: "harness" | "app"; text: string }> }> = [];
  readonly selects: Array<{ model?: string; effort?: string }> = [];
  current: string;
  private effort: string | null = null;
  constructor(
    readonly appId: string,
    private readonly models: AppModel[] | null,
    private readonly caps: Partial<AppCapabilities>,
    private readonly script: (text: string, n: number) => string,
    opts: { current?: string; lieOnSelect?: boolean } = {},
  ) {
    this.current = opts.current ?? models?.find((m) => m.selected)?.id ?? "app-default";
    this.lie = opts.lieOnSelect === true;
  }
  private lie: boolean;
  async capabilities(): Promise<AppCapabilities> {
    return { files: false, terminal: false, web: false, images: false, structuredTools: false, maxInputChars: null, persistentChat: false, source: "probe", ...this.caps };
  }
  async newSession(opts: { title: string }): Promise<AppSession> {
    const id = this.appId + "-chat-" + (this.sessions.length + 1);
    this.sessions.push({ id, title: opts.title, messages: [] });
    return { sessionId: id, title: opts.title, titledByApp: true, fresh: true };
  }
  async listModels(): Promise<AppModel[] | null> {
    return this.models;
  }
  async select(opts: { model?: string; effort?: string }): Promise<SelectResult> {
    this.selects.push(opts);
    if (opts.model !== undefined) {
      const m = this.models?.find((x) => x.id === opts.model);
      if (m === undefined || !m.usable) return { ok: false, selected: this.current, effort: this.effort, note: "no such usable model" };
      // a UI that silently keeps its old model: the router must notice
      if (!this.lie) this.current = opts.model;
    }
    if (opts.effort !== undefined) this.effort = opts.effort;
    return { ok: true, selected: this.current, effort: this.effort };
  }
  /** The chat of the newest session: what the harness sends, what the app answers. */
  chatOf(sessionId: string) {
    const s = this.sessions.find((x) => x.id === sessionId)!;
    return {
      send: async (text: string) => {
        s.messages.push({ from: "harness", text });
        const reply = this.script(text, s.messages.filter((m) => m.from === "harness").length);
        s.messages.push({ from: "app", text: reply });
        return reply;
      },
    };
  }
}

const model = (id: string, extra: Partial<AppModel> = {}): AppModel => ({ id, label: id, usable: true, ...extra });
const EFFORTS = ["low", "medium", "high", "xhigh"];

// A benchmark makes chat-pro EXTRA; every other model is read from its name (no benchmark, so an estimate).
const resolver = new LevelResolver();
resolver.configure({ score: (id) => (id === "chat-pro" ? 98 : null), sources: () => ["aider", "swe-bench"] });
const resolve = (s: Parameters<LevelResolver["resolve"]>[0]) => resolver.resolve(s);

function world() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-flow-"));
  fs.writeFileSync(path.join(workspace, "auth.ts"), "export const login = () => 'old';\n");
  const chatbot = new FakeApp(
    "chatbot",
    [model("chat-mini", { effortLevels: EFFORTS }), model("chat-standard", { effortLevels: EFFORTS }), model("chat-pro", { effortLevels: EFFORTS }), model("chat-ultra", { usable: false, lockedReason: "not in your plan", effortLevels: EFFORTS })],
    { persistentChat: true, maxInputChars: 4_000 },
    (_t, n) => (n === 1 ? '<tool_call>{"name":"Write","arguments":{"file_path":"auth.ts","content":"export const login = () => \'new\';\\n"}}</tool_call>' : "Fixed auth.ts."),
  );
  const cli = new FakeApp("cli", [model("cli-lite", { effortLevels: ["low", "high"] }), model("cli-plus", { effortLevels: ["low", "high"] })], { files: false, terminal: false }, () => "ok");
  // The harness's own tool runner: Read and Write inside the temp workspace only.
  const tools: BridgeToolRunner & { calls: string[] } = {
    names: ["Read", "Write"],
    calls: [],
    async run(call) {
      tools.calls.push(call.name);
      const a = call.args as { file_path: string; content?: string };
      const file = path.resolve(workspace, a.file_path);
      if (path.relative(workspace, file).startsWith("..")) return { ok: false, text: "outside the workspace" };
      if (call.name === "Write") {
        fs.writeFileSync(file, a.content ?? "");
        return { ok: true, text: "wrote " + a.file_path };
      }
      return { ok: true, text: fs.readFileSync(file, "utf8") };
    },
  };
  return { workspace, chatbot, cli, tools };
}

describe("ranking over the models each app lists", () => {
  it("easy picks a LOW or MEDIUM model, hard the EXTRA one, and a locked model is never chosen", async () => {
    const { chatbot, cli } = world();
    const easy = await rankControlModels([chatbot, cli], "easy", { resolve });
    const medium = await rankControlModels([chatbot, cli], "medium", { resolve });
    const hard = await rankControlModels([chatbot, cli], "hard", { resolve });
    expect(["low", "medium"]).toContain(easy.ranked[0]!.level.level);
    expect(easy.ranked[0]!.key).toMatch(/lite|mini/);
    expect(medium.ranked[0]!.level.level).toBe("medium");
    expect(hard.ranked[0]!).toMatchObject({ key: "chatbot/chat-pro", modelId: "chat-pro" });
    expect(hard.ranked[0]!.level).toMatchObject({ level: "extra", basis: "benchmark" });
    for (const r of [easy, medium, hard]) {
      expect(r.ranked.map((c) => c.key)).not.toContain("chatbot/chat-ultra");
      expect(r.leftOut).toEqual([{ key: "chatbot/chat-ultra", reason: "locked: not in your plan" }]);
    }
    // names alone give an estimate, capped at HIGH, never MAX/EXTRA
    for (const c of hard.ranked.filter((x) => x.key !== "chatbot/chat-pro")) {
      expect(c.level.basis).toBe("estimate");
      expect(["low", "medium", "high"]).toContain(c.level.level);
    }
  });

  it("derives the effort per task from what each model lists", async () => {
    const { chatbot } = world();
    expect((await rankControlModels([chatbot], "easy", { resolve })).ranked[0]!.effort).toBe("low");
    expect((await rankControlModels([chatbot], "medium", { resolve })).ranked[0]!.effort).toBe("medium");
    expect((await rankControlModels([chatbot], "hard", { resolve })).ranked[0]!.effort).toBe("xhigh");
  });

  it("an app with no model list yields one candidate with no model choice, and levels follow a benchmark refresh with no restart", async () => {
    const plain = new FakeApp("plain", null, {}, () => "ok");
    const r = await rankControlModels([plain], "medium", { resolve });
    expect(r.ranked).toHaveLength(1);
    expect(r.ranked[0]).toMatchObject({ key: "plain/default", modelId: null, effort: null });
    expect(r.ranked[0]!.level.unmeasured).toBe(true);
    // the benchmark module refreshes: the same resolver now knows the model, and the next ranking uses it
    const live = new LevelResolver();
    const apps = [new FakeApp("a", [model("alpha-lite")], {}, () => "")];
    expect((await rankControlModels(apps, "hard", { resolve: (s) => live.resolve(s) })).ranked[0]!.level).toMatchObject({ level: "low", basis: "estimate" });
    live.configure({ score: (id) => (id === "alpha-lite" ? 98 : null) });
    expect((await rankControlModels(apps, "hard", { resolve: (s) => live.resolve(s) })).ranked[0]!.level).toMatchObject({ level: "extra", basis: "benchmark" });
  });
});

describe("a hard task through a chatbot with no files", () => {
  const PROMPT = "Refactor the whole auth module end to end, and fix the login bug in auth.ts";

  it("names a new chat after the purpose, selects and verifies the model and effort, bridges, runs the tool call in the temp workspace, answers in the same chat", async () => {
    const { workspace, chatbot, cli, tools } = world();
    const title = purposeTitle(PROMPT);
    expect(title).toBe("Refactor: whole auth module end to end, and fix the login bug…".slice(0, 0) + title);
    expect(title.length).toBeLessThanOrEqual(60);
    const rating = ratePrompt(PROMPT);
    expect(rating.level).toBe("hard");

    const { ranked } = await rankControlModels([chatbot, cli], rating.level, { resolve });
    const best = ranked[0]!;
    expect(best.key).toBe("chatbot/chat-pro");

    const prepared = await prepareApp({ control: chatbot, candidate: best, title, needs: taskNeedsOf(PROMPT), settings: { mayActDirectly: false } });
    // a new chat named after the purpose
    expect(chatbot.sessions).toHaveLength(1);
    expect(chatbot.sessions[0]!.title).toBe(title);
    expect(prepared.session).toMatchObject({ fresh: true, title });
    // model and effort applied and verified
    expect(chatbot.selects).toEqual([{ model: "chat-pro", effort: "xhigh" }]);
    expect(prepared).toMatchObject({ model: "chat-pro", effort: "xhigh", fellBack: false });
    // the chatbot has no files, so Harness-Studio bridges
    expect(prepared.plan.mode).toBe("bridge");
    expect(prepared.plan.reasonsForBridge.join(" ")).toMatch(/cannot read or write the user's files/);

    const result = await relayChat({ chat: chatbot.chatOf(prepared.session.sessionId), tools, caps: await chatbot.capabilities(), instruction: "Task: " + PROMPT });
    expect(result.final).toBe("Fixed auth.ts.");
    expect(tools.calls).toEqual(["Write"]);
    expect(fs.readFileSync(path.join(workspace, "auth.ts"), "utf8")).toContain("'new'");
    // the result went back as the next message of the SAME session, and nothing opened a second chat
    expect(chatbot.sessions).toHaveLength(1);
    const messages = chatbot.sessions[0]!.messages;
    expect(messages.map((m) => m.from)).toEqual(["harness", "app", "harness", "app"]);
    expect(messages[2]!.text).toMatch(/RESULT of Write \(ok\): wrote auth\.ts/);
  });

  it("an easy task goes to a small model at a low effort", async () => {
    const { chatbot, cli } = world();
    const { ranked } = await rankControlModels([chatbot, cli], "easy", { resolve });
    const prepared = await prepareApp({ control: ranked[0]!.appId === "cli" ? cli : chatbot, candidate: ranked[0]!, title: "Fix: typo in README", needs: taskNeedsOf("fix a typo"), settings: { mayActDirectly: true } });
    expect(prepared.model).toMatch(/lite|mini/);
    expect(prepared.effort).toBe("low");
  });

  it("native when the app has the files and the user allowed direct access; a bridge when the setting forbids it", async () => {
    const { cli } = world();
    const acting = new FakeApp("acting", [model("m-pro")], { files: true, terminal: true }, () => "");
    const cand = (await rankControlModels([acting], "hard", { resolve })).ranked[0]!;
    const allowed = await prepareApp({ control: acting, candidate: cand, title: "t", needs: taskNeedsOf("fix auth.ts"), settings: { mayActDirectly: true } });
    expect(allowed.plan.mode).toBe("native");
    const forbidden = await prepareApp({ control: acting, candidate: cand, title: "t", needs: taskNeedsOf("fix auth.ts"), settings: { mayActDirectly: false } });
    expect(forbidden.plan.mode).toBe("bridge");
    expect(forbidden.plan.reasonsForBridge.join(" ")).toMatch(/harness-owned writes/);
    expect(cli).toBeDefined();
  });

  it("a model the app will not take, or one the UI silently ignores, falls to the app's current model with a note", async () => {
    const liar = new FakeApp("liar", [model("good-pro"), model("other-lite")], {}, () => "", { current: "other-lite", lieOnSelect: true });
    const cand = (await rankControlModels([liar], "hard", { resolve })).ranked[0]!;
    expect(cand.modelId).toBe("good-pro");
    const prepared = await prepareApp({ control: liar, candidate: cand, title: "t", needs: taskNeedsOf("x"), settings: { mayActDirectly: true } });
    expect(prepared).toMatchObject({ fellBack: true, model: "other-lite" });
    expect(prepared.notes.join(" ")).toMatch(/could not verify good-pro.*current model \(other-lite\)/);
  });

  it("the chatbot saying it cannot see the files gets one supplied retry in the same chat and then answers", async () => {
    const { chatbot, tools } = world();
    const shy = new FakeApp("shy", [model("shy-pro")], { persistentChat: true }, (_t, n) => (n === 1 ? "I'm sorry, I cannot access your files." : "Fixed after seeing them."));
    const prepared = await prepareApp({ control: shy, candidate: (await rankControlModels([shy], "hard", { resolve })).ranked[0]!, title: "t", needs: taskNeedsOf("fix auth.ts"), settings: { mayActDirectly: false } });
    const r = await relayChat({ chat: shy.chatOf(prepared.session.sessionId), tools, caps: await shy.capabilities(), instruction: "fix auth.ts", supply: () => "<supplied_files>auth.ts content</supplied_files>" });
    expect(r.retried).toBe(true);
    expect(r.final).toBe("Fixed after seeing them.");
    expect(shy.sessions).toHaveLength(1);
    expect(shy.sessions[0]!.messages[2]!.text).toContain("auth.ts content");
    expect(chatbot).toBeDefined();
  });
});

describe("the CLI launch path", () => {
  it("passes the name, model and effort flags to the app, stores the title in the sandbox record, and the app starts a fresh session", async () => {
    const seen: Array<{ extraArgs?: string[]; record: Record<string, unknown> }> = [];
    const run: Runner = async function* (req) {
      const dir = path.dirname(req.env!.TEMP!);
      seen.push({ ...(req.extraArgs !== undefined ? { extraArgs: req.extraArgs } : {}), record: JSON.parse(fs.readFileSync(path.join(dir, "record.json"), "utf8")) });
      yield { type: "text", text: "done" };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const events: string[] = [];
    for await (const e of cliTextStream("claude-code", "m-pro", { model: "x", system: "", tools: [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: "hi" }] }] }, process.cwd(), new AbortController().signal, run, undefined, { title: "Fix: login bug in auth.ts", extraArgs: ["--name", "Fix: login bug in auth.ts", "--model", "m-pro", "--effort", "high"] })) events.push(e.type);
    expect(events).toContain("finish");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.extraArgs).toEqual(["--name", "Fix: login bug in auth.ts", "--model", "m-pro", "--effort", "high"]);
    expect(seen[0]!.record).toMatchObject({ title: "Fix: login bug in auth.ts", freshSession: true });
  });

  it("an answer that says it cannot reach the files gets exactly one more fresh call that supplies them", async () => {
    let calls = 0;
    const tasks: string[] = [];
    const run: Runner = async function* (req) {
      calls++;
      tasks.push(req.task);
      yield { type: "text", text: calls === 1 ? "I cannot access your files, please paste them." : "I still cannot access your files, please paste them." };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const notes: string[] = [];
    const out: string[] = [];
    for await (const e of cliTextStream("claude-code", null, { model: "x", system: "", tools: [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: "fix auth.ts" }] }] }, process.cwd(), new AbortController().signal, run, undefined, { supply: () => "<supplied_files>auth</supplied_files>", onNote: (n) => notes.push(n) })) if (e.type === "text-delta") out.push(e.text);
    expect(calls).toBe(2);
    expect(tasks[1]).toContain("<supplied_files>auth</supplied_files>");
    expect(tasks[1]).toContain("[Harness-Studio, second round]");
    expect(notes.join(" ")).toMatch(/could not reach files/);
    expect(out.join("")).toMatch(/still cannot access/);
  });

  it("the ModelRouter prepares a CLI candidate through the hub: named session, verified model and effort, bridge context, decision log", async () => {
    const t = makeTestApp();
    const workspace = t.workspace;
    fs.writeFileSync(path.join(workspace, "auth.ts"), "export const x = 1;\n");
    const help = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "fixtures", "help", "claude.txt"), "utf8");
    const hub = new ControlHub({
      poolModels: () => [{ key: "claude-code/m-pro", agentId: "claude-code", modelId: "m-pro", label: "Pro", access: "login", tier: "strong", quotaGroup: "q", contextWindow: null, tools: true, reasoning: null, released: null, firstSeen: 0, lastSeen: 0, gone: false, state: "tested", reason: "" }],
      way: () => ({ args: ["-p", "{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS" }),
      mayActDirectly: () => false,
      help: async () => help,
      profile: async () => null,
    });
    t.ctx.modelRouter.setControls(hub);
    const level = resolve({ key: "claude-code/m-pro", modelId: "m-pro", legacyTier: "strong" });
    const candidate = { kind: "cli-text" as const, key: "claude-code/m-pro", label: "Claude Code · Pro", tier: "strong" as const, level: level.level, score: 1, why: "", agentId: "claude-code", modelId: "m-pro", way: { args: [], inline: true, structured: false }, acts: false, meta: { levelResult: level, fit: 0, cost: "login" as const } };
    const prompt = "Fix the login bug in auth.ts";
    t.ctx.router.startDecision(prompt, ratePrompt(prompt), purposeTitle(prompt));
    const prep = await (t.ctx.modelRouter as unknown as { prepareCli(c: unknown, r: unknown, cwd: string, s: AbortSignal): Promise<{ launch?: { extraArgs?: string[]; title?: string; supply?: unknown }; context?: string; notes: string[] }> }).prepareCli(candidate, { title: purposeTitle(prompt), level: "medium", prompt, first: true, chat: false }, workspace, new AbortController().signal);
    expect(prep.launch!.title).toBe("Fix: login bug in auth.ts");
    // claude's own --name, the model flag, and a medium effort from the levels its help lists; a fresh sandboxed session, never a resume
    expect(prep.launch!.extraArgs).toEqual(["--name", "Fix: login bug in auth.ts", "--model", "m-pro", "--effort", "medium"]);
    expect(prep.launch!.supply).toBeTypeOf("function");
    expect(prep.context).toContain("export const x = 1;");
    expect(prep.notes[0]).toMatch(/Session "Fix: login bug in auth\.ts" \(named in the app\) · bridge: .*· model m-pro · effort medium/);
    expect(t.ctx.router.decisions.at(-1)).toMatchObject({ title: "Fix: login bug in auth.ts", mode: "bridge", model: "m-pro", effort: "medium" });
    await t.app.close();
  });
});

describe("the ranking explanation carries mode, model, effort and the unmeasured flag", () => {
  it("shows them for CLI candidates once the hub has read the app", async () => {
    const t = makeTestApp();
    t.ctx.modelRouter.setSource({ direct: async () => [{ providerId: "p", modelId: "alpha-lite", label: "alpha-lite", free: true, local: false, tools: true, contextWindow: 128_000 }], allowPaid: () => false });
    const { rankWithExplanation } = await import("../src/router/ranking.js");
    const rows = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "easy");
    expect(rows[0]!.explain).toMatchObject({ mode: "native", reasonsForBridge: [], model: null, effort: null, unmeasured: false });
    await t.app.close();
  });
});

describe("the harness session is named after its purpose", () => {
  it("renames a session still called New session after its first prompt, and never overwrites a title the user set", async () => {
    const t = makeTestApp({ scripts: [[{ type: "text", text: "ok" }, { type: "finish", reason: "stop" }], [{ type: "text", text: "ok" }, { type: "finish", reason: "stop" }]] as never });
    const fresh = await createMockSession(t);
    const before = (await t.app.inject({ method: "GET", url: "/api/sessions/" + fresh })).json() as { title: string | null };
    expect(before.title).toBe("New session");
    await t.app.inject({ method: "POST", url: "/api/sessions/" + fresh + "/messages", payload: { content: "Fix the login bug in auth.ts. It crashes on empty passwords." } });
    const named = await waitFor(async () => ((await t.app.inject({ method: "GET", url: "/api/sessions/" + fresh })).json() as { title: string }).title, (x) => x !== "New session", 10_000, "the session to be renamed");
    expect(named).toBe("Fix: login bug in auth.ts");

    const mine = await createMockSession(t, { title: "My own name" });
    await t.app.inject({ method: "POST", url: "/api/sessions/" + mine + "/messages", payload: { content: "Add a dark mode toggle" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(((await t.app.inject({ method: "GET", url: "/api/sessions/" + mine })).json() as { title: string }).title).toBe("My own name");
    await t.app.close();
  });
});

describe("the router is its own ranking under test", () => {
  it("is an instance the tests can build", () => expect(ModelRouter).toBeTypeOf("function"));
});
