/** What the app says about each AI app is what the router really knows; and an app picked by hand is the only one asked. */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { filteredEnv } from "../src/connectors/agent-env.js";
import type { FoundCliAgent } from "../src/agents.js";
import { ModelPool, tierOf, type Listed } from "../src/model-pool.js";
import { verdictOf } from "../src/router/app-state.js";
import type { Connection } from "../src/router/connect.js";
import { isErrorNotice, mayBeErrorNotice } from "../src/router/availability.js";
import { appModelId, appOfModelId } from "../src/router/index.js";
import { textModeReport, withoutWrapping } from "../src/router/cli-text.js";
import { deadLocalRelay, listening, localRelayOf } from "../src/router/local-relay.js";
import { ModelRouter, type RouteState } from "../src/router/models.js";
import { Router } from "../src/router/router.js";
import type { Chunk, RunRequest } from "../src/router/transports.js";

const homes: string[] = [];
function home(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-"));
  homes.push(dir);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}
afterEach(() => { for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function openPort(): Promise<{ port: number; close(): Promise<void> }> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as net.AddressInfo).port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe("an agent whose settings point at a program on this computer", () => {
  it("is found from the agent's own settings, without keeping any other value", () => {
    const dir = home({ ".thing/settings.json": JSON.stringify({ env: { THING_AUTH_TOKEN: "sk-not-to-be-kept", THING_BASE_URL: "http://127.0.0.1:8045" } }) });
    const relay = localRelayOf(["thing"], dir);
    expect(relay).toMatchObject({ key: "THING_BASE_URL", url: "http://127.0.0.1:8045", port: 8045 });
    expect(JSON.stringify(relay)).not.toContain("sk-not-to-be-kept");
  });

  it("leaves out addresses elsewhere and lower-case provider entries", () => {
    expect(localRelayOf(["thing"], home({ ".thing/settings.json": '{"env":{"THING_BASE_URL":"https://api.example.com"}}' }))).toBeNull();
    expect(localRelayOf(["thing"], home({ ".thing/config.toml": 'base_url = "http://localhost:11434/v1"' }))).toBeNull();
    expect(localRelayOf(["thing"], home({}))).toBeNull();
  });

  it("is dead only while nothing listens there", async () => {
    const open = await openPort();
    const dir = home({ ".thing/settings.json": '{"env":{"THING_BASE_URL":"http://127.0.0.1:' + open.port + '"}}' });
    expect(await listening(open.port)).toBe(true);
    expect(await deadLocalRelay(["thing"], dir)).toBeNull();
    await open.close();
    expect((await deadLocalRelay(["thing"], dir))?.port).toBe(open.port);
  });
});

describe("the Apps page says what the connection says", () => {
  const conn = (state: Connection["state"], extra: Partial<Connection> = {}): Connection => ({ agentId: "a", name: "A", agentVersion: "1", at: 0, state, transport: null, way: null, handshakeOk: false, hasUsableQuota: false, answeredModel: null, note: "the note", tried: [], ...extra }) as Connection;

  it("connected only for a connection that answered; a missing sign-in and a used-up quota are named", () => {
    expect(verdictOf(conn("connected"), "a")).toMatchObject({ status: "connected", reasonCode: "CONNECTED" });
    expect(verdictOf(conn("needs sign-in"), "agent-a")).toMatchObject({ status: "needs attention", reasonCode: "NOT_LOGGED_IN" });
    expect(verdictOf(conn("needs sign-in"), "agent-a")!.humanReason).toContain("`agent-a`");
    expect(verdictOf(conn("quota exhausted"), "a")).toMatchObject({ status: "needs attention", reasonCode: "QUOTA_REACHED" });
    expect(verdictOf(conn("busy", { relayDown: true } as Partial<Connection>), "a")).toMatchObject({ reasonCode: "PROVIDER_NOT_RUNNING", humanReason: "the note" });
  });

  it("repeats what the agent itself said", () => {
    const c = conn("no way found", { tried: [{ way: "w", transport: "t", ok: false, ms: 1, error: "account\n paused" }] as never });
    expect(verdictOf(c, "a")!.humanReason).toContain("It said: account paused");
  });
});

describe("started from inside a vendor's own app", () => {
  it("does not hand that session's variables to the user's installed program", () => {
    const base = { PATH: "p", ANTHROPIC_BASE_URL: "http://session", ANTHROPIC_API_KEY: "k" };
    expect(filteredEnv(base, "claude-code")).toMatchObject({ ANTHROPIC_BASE_URL: "http://session" });
    const inside = filteredEnv({ ...base, CLAUDECODE: "1" }, "claude-code");
    expect(inside.PATH).toBe("p");
    expect(inside.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(inside.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe("an agent's own wrapping", () => {
  it("is left out of the answer, and code is left alone", () => {
    expect(withoutWrapping("</USER_REQUEST>\n<EXTRA_METADATA>\nThe time is 10:00.\n</EXTRA_METADATA>\nAll done.")).toBe("All done.");
    expect(withoutWrapping("</USER_REQUEST>\n<EXTRA_METADATA>\nx\n</EXTRA_METADATA>")).toBe("");
    for (const same of ["Use <div> and <MY_TAG> inline.", "```xml\n<USER_REQUEST>\nhi\n</USER_REQUEST>\n```", "plain"]) expect(withoutWrapping(same)).toBe(same);
  });
});

describe("an app picked by hand", () => {
  const AGENTS: FoundCliAgent[] = ["codex", "opencode"].map((id) => ({ id, name: id, path: "x", acp: false, ready: true }));
  const listed = (agentId: string): Listed => ({ agentId, modelId: "default", label: agentId, access: "login", tier: tierOf("default"), quotaGroup: agentId, contextWindow: null, tools: true, reasoning: null, released: null });
  const user = (text: string): CanonicalMessage => ({ id: "u", role: "user", blocks: [{ kind: "text", text }] });

  async function ask(onlyApp: string | null, text: string, fails: string[] = [], says: Record<string, string> = {}) {
    const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [listed(id)] });
    pool.setBudget({ autoVerify: false });
    await pool.refresh(["codex", "opencode"]);
    const calls: string[] = [];
    const mr = new ModelRouter(new Router(pool, { agents: async () => AGENTS }));
    mr.setConnections({ wayFor: () => ({ args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS", model: null, id: "proved" }), markUnavailable: () => undefined, view: () => [] } as never);
    mr.setCliRunner(async function* (req: RunRequest): AsyncGenerator<Chunk> {
      calls.push(req.agentId);
      if (fails.includes(req.agentId)) yield { type: "exit", code: 1, stderr: "it broke" };
      else {
        yield { type: "text", text: says[req.agentId] ?? "ok from " + req.agentId };
        yield { type: "exit", code: 0, stderr: "" };
      }
    });
    (mr as unknown as { waitForModelsMs: number }).waitForModelsMs = 0;
    const state: RouteState = { key: "k", current: null, queue: [], rating: null, ...(onlyApp !== null ? { onlyApp } : {}), resolve: async () => { throw new Error("none"); } };
    const events: Array<{ type: string; error?: { detail: string } }> = [];
    for await (const e of mr.stream(state, { model: "x", messages: [user(text)], tools: [] } as never, "C:/work", new AbortController().signal)) events.push(e as never);
    return { calls, text: events.filter((e) => e.type === "text-delta").map((e) => (e as unknown as { text: string }).text).join(""), error: events.find((e) => e.type === "error")?.error?.detail };
  }

  it("has a model id of its own", () => {
    expect(appOfModelId(appModelId("codex"))).toBe("codex");
    for (const id of ["auto", "app:", null, undefined, "gpt-6"]) expect(appOfModelId(id)).toBeNull();
  });

  it("is the one that is asked, for work and for small talk", async () => {
    expect((await ask("opencode", "implement a parser for csv files")).calls).toEqual(["opencode"]);
    expect((await ask("codex", "implement a parser for csv files")).calls).toEqual(["codex"]);
    expect((await ask("opencode", "hi")).calls).toEqual(["opencode"]);
  });

  it("two agents at work at once are each recorded under their own request", async () => {
    const pool = new ModelPool(null, { locate: async () => "C:/fake.exe", version: async () => "1", list: async (id) => [listed(id)] });
    pool.setBudget({ autoVerify: false });
    await pool.refresh(["codex", "opencode"]);
    const router = new Router(pool, { agents: async () => AGENTS });
    const mr = new ModelRouter(router);
    mr.setConnections({ wayFor: () => ({ args: ["{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS", model: null, id: "proved" }), markUnavailable: () => undefined, view: () => [] } as never);
    mr.setCliRunner(async function* (req: RunRequest): AsyncGenerator<Chunk> {
      await new Promise((r) => setTimeout(r, req.agentId === "codex" ? 80 : 20));
      yield { type: "text", text: "ok" };
      yield { type: "exit", code: 0, stderr: "" };
    });
    const go = async (onlyApp: string, text: string) => {
      const state: RouteState = { key: onlyApp, current: null, queue: [], rating: null, onlyApp, resolve: async () => { throw new Error("none"); } };
      for await (const _ of mr.stream(state, { model: "x", messages: [user(text)], tools: [] } as never, "C:/work", new AbortController().signal)) { /* read to the end */ }
    };
    await Promise.all([go("codex", "implement a parser for csv files"), go("opencode", "implement a writer for xml files")]);
    const of = (word: string) => router.decisions.find((d) => d.prompt.includes(word));
    expect(of("parser")).toMatchObject({ picked: "codex/default", tried: [{ key: "codex/default" }] });
    expect(of("writer")).toMatchObject({ picked: "opencode/default", tried: [{ key: "opencode/default" }] });
  });

  it("an app's own trouble printed as its answer is no answer: the next model takes the work", async () => {
    const trouble = "\u26a0\ufe0f There was a network issue connecting to the server, please try again.";
    const first = (await ask(null, "implement a parser for csv files")).calls[0]!;
    const r = await ask(null, "implement a parser for csv files", [], { [first]: trouble });
    expect(r.calls).toEqual([first, first === "codex" ? "opencode" : "codex"]);
    expect(r.text).toMatch(/^ok from/);
    // An answer that only begins with a warning sign, or talks about such an error, is passed on whole.
    const real = "\u26a0\ufe0f The tests pass, but the port is fixed.";
    expect(await ask(null, "implement a parser for csv files", [], { [first]: real })).toMatchObject({ calls: [first], text: real });
    for (const t of [trouble, "\u26a0\ufe0f failed to construct executor: plan model not specified; you must specify a valid model", "Error: connection timed out. Retry later.", "Unable to reach the server, please try again."]) expect(isErrorNotice(t), t).toBe(true);
    for (const t of ["", "The network error is fixed: the client now tries again.", real, "Error handling now covers time-outs, and the server retries later.".repeat(8)]) expect(isErrorNotice(t), t).toBe(false);
    expect(mayBeErrorNotice("I ")).toBe(true);
    expect(mayBeErrorNotice("I have")).toBe(false);
  });

  it("is never replaced by another one when it fails: the user is told", async () => {
    const r = await ask("codex", "implement a parser for csv files", ["codex"]);
    expect(new Set(r.calls)).toEqual(new Set(["codex"]));
    expect(r.error).toMatch(/codex can't take this/);
    expect(r.error).toMatch(/You picked this app yourself/);
  });
});

describe("a conversation too long for the app", () => {
  const say = (role: "user" | "assistant", text: string): CanonicalMessage => ({ id: text.slice(0, 5), role, blocks: [{ kind: "text", text }] });
  const result = (text: string): CanonicalMessage => ({ id: "r", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t", isError: false, content: [{ kind: "text", text }] }] });
  const prompt = (messages: CanonicalMessage[], max = 20_000) => textModeReport({ model: "m", messages, tools: [] }, false, false, max).prompt;

  it("loses old results, never what the user asked for", () => {
    const work = Array.from({ length: 30 }, (_, i) => result("result " + i + " " + "x".repeat(2_500)));
    const p = prompt([say("user", "REVIEW store.js and give two findings"), say("user", "<harness_reminder>\nSkills that fit: none\n</harness_reminder>"), ...work]);
    expect(p).toContain("REVIEW store.js and give two findings");
    expect(p).toContain("[earlier steps cut]");
    expect(p).toContain("result 29 ");
    expect(p).not.toContain("result 2 x");
  });

  it("keeps the first and the newest request, each once, and stays inside the limit", () => {
    const work = Array.from({ length: 30 }, (_, i) => result("result " + i + " " + "x".repeat(2_500)));
    const p = prompt([say("user", "FIRST request"), ...work, say("user", "SECOND request"), ...work.slice(0, 20)]);
    expect(p.split("FIRST request")).toHaveLength(2);
    expect(p.split("SECOND request")).toHaveLength(2);
    expect(p.indexOf("FIRST request")).toBeLessThan(p.indexOf("SECOND request"));
    expect(p.length).toBeLessThan(20_500);
    // One that is still in the part that is kept is not repeated; a very long one is shortened, not dropped.
    expect(prompt([...work, say("user", "ONLY request")]).split("ONLY request")).toHaveLength(2);
    expect(prompt([say("user", "HUGE " + "y".repeat(60_000) + " END"), ...work]).length).toBeLessThan(20_500);
  });
});
