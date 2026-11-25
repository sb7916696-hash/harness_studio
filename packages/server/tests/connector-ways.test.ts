/**
 * Ladder gaps closed 2026-11-25 (docs/engineering/live/universal-connector.md section 4):
 *  1. endpoint injection called from the connection ladder, "uses local model" only when the endpoint's own counter moved;
 *  2. structured headless (json / stream-json), local HTTP server and MCP server ways handed to real runners;
 *  3. D-1: a reply that only states an intention is a FAILED step.
 * Result classes in the test names: "mock" = a stand-in Runner or stream (proves wiring); "local-fixture" = real child processes of the
 * fake CLI fixture and a stand-in OpenAI-compatible endpoint on a loopback port. Nothing here is proof for any real app.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS } from "../src/agents.js";
import { ProfileStore } from "../src/connectors/index.js";
import { Connections } from "../src/router/connect.js";
import { realProfileFs } from "../src/router/connector-bridge.js";
import { cliTextStream } from "../src/router/cli-text.js";
import { guardIntentOnly, intentOnlyReason } from "../src/router/intent-guard.js";
import { resolveLocalEndpoint, startCountingProxy } from "../src/router/local-endpoint.js";
import type { Runner } from "../src/router/transports.js";
import { fake, FAKES_JS } from "./fixtures/connectors/testbed.js";

const CALL = '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "conn-ways-"));
const req = (tools = true): HarnessModelRequest => ({ model: "x", system: "", tools: tools ? [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } as never }] : [], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: "create probe.txt" }] }] });
async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const runnerOf = (text: string): Runner => async function* () {
  yield { type: "text", text };
  yield { type: "exit", code: 0, stderr: "" };
};
const drop = (id: string) => {
  const i = CLI_AGENTS.findIndex((d) => d.id === id);
  if (i >= 0) CLI_AGENTS.splice(i, 1);
};

describe("D-1: an intent-only reply is a failed step (any agent, any transport)", () => {
  it("unit: what counts as intent only, and what does not", () => {
    for (const t of [
      "I'll explore the codebase first.",
      "Plan only: approve and I'll apply it.",
      "Let me start by reading the file.",
      "I can't write files in plan mode, here is what I would change.",
      "Here is the plan:\n1. edit a.js\n2. run tests\nPlease approve it and I'll go ahead.",
    ]) expect(intentOnlyReason(t), t).not.toBeNull();
    for (const t of ["Created hello.js and it prints hi.", "Done. I've updated the file.", "The answer is 42.", "Here is the summary of the repo: it has three packages.", ""]) expect(intentOnlyReason(t), t).toBeNull();
  });

  it("mock stream: text only + stop becomes an error without finish, nothing was said before it", async () => {
    const stream = (async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "answered-by", appId: "x", modelId: null, transport: "CLI-ACP", modelSource: "requested" };
      yield { type: "text-delta", text: "I'll explore the code and then make the change." };
      yield { type: "finish", reason: "stop" };
    })();
    const ev = await collect(guardIntentOnly(stream, req()));
    expect(ev.map((e) => e.type)).toEqual(["answered-by", "error"]);
    expect((ev[1] as { error: { detail: string } }).error.detail).toMatch(/intent-only/);
  });

  it("mock stream: a tool call (with or without words) passes untouched; a real answer passes; no tools offered: never judged", async () => {
    const withCall = (async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "text-delta", text: "I'll write it now." };
      yield { type: "tool-call", id: "1", name: "Write", argsDelta: "{}" };
      yield { type: "finish", reason: "tool_use" };
    })();
    expect((await collect(guardIntentOnly(withCall, req()))).map((e) => e.type)).toEqual(["text-delta", "tool-call", "finish"]);
    const answer = (async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "text-delta", text: "Done: hello.js now prints hi." };
      yield { type: "finish", reason: "stop" };
    })();
    expect((await collect(guardIntentOnly(answer, req()))).map((e) => e.type)).toEqual(["text-delta", "finish"]);
    const chat = (async function* (): AsyncGenerator<ProviderEvent> {
      yield { type: "text-delta", text: "I'll be happy to help." };
      yield { type: "finish", reason: "stop" };
    })();
    expect((await collect(guardIntentOnly(chat, req(false)))).map((e) => e.type)).toEqual(["text-delta", "finish"]);
  });

  it("mock runner through cliTextStream + guard: 'I'll do X' fails the step, the same agent giving a command passes", async () => {
    const intent = await collect(guardIntentOnly(cliTextStream("any-agent", null, req(), os.tmpdir(), new AbortController().signal, runnerOf("I'll create probe.txt for you.")), req()));
    expect(intent.some((e) => e.type === "error")).toBe(true);
    expect(intent.some((e) => e.type === "finish")).toBe(false);
    const acted = await collect(guardIntentOnly(cliTextStream("any-agent", null, req(), os.tmpdir(), new AbortController().signal, runnerOf(CALL)), req()));
    expect(acted.some((e) => e.type === "tool-call")).toBe(true);
    expect(acted.some((e) => e.type === "error")).toBe(false);
  });
});

describe("item 2: structured output is parsed into the task result (mock runner printing the envelope)", () => {
  const way = (parser: "json" | "ndjson") => ({ args: ["x", "{prompt}"], inline: true, structured: false, transport: "CLI-HEADLESS" as const, parser });
  it("stream-json: the result event's text holds the command", async () => {
    const out = [JSON.stringify({ type: "system" }), JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "thinking" }] } }), JSON.stringify({ type: "result", result: CALL })].join("\n");
    const ev = await collect(cliTextStream("any-agent", null, req(), os.tmpdir(), new AbortController().signal, runnerOf(out), way("ndjson")));
    expect(ev.find((e) => e.type === "tool-call")).toMatchObject({ name: "Write" });
  });
  it("json: a single object with a result", async () => {
    const ev = await collect(cliTextStream("any-agent", null, req(), os.tmpdir(), new AbortController().signal, runnerOf(JSON.stringify({ result: "All done, nothing to change.", session_id: "s" })), way("json")));
    expect(ev.find((e) => e.type === "text-delta")).toMatchObject({ text: "All done, nothing to change." });
  });
  it("an envelope with no answer in it is an error, not a reply", async () => {
    const ev = await collect(cliTextStream("any-agent", null, req(), os.tmpdir(), new AbortController().signal, runnerOf(JSON.stringify({ type: "system", subtype: "init" })), way("ndjson")));
    expect(ev.some((e) => e.type === "error")).toBe(true);
  });
});

function hooks(profileDir: string, target: ReturnType<typeof fake>, extra: Record<string, unknown> = {}) {
  return { help: async () => "", locate: async () => process.execPath, unknownCli: { target: () => target, profiles: new ProfileStore(profileDir, realProfileFs), timeoutMs: 8000 }, ...extra };
}

describe("item 2: planned ways reach real runners (local-fixture: real fake-CLI child processes; the model is a stand-in that replies with a command)", () => {
  it("structured headless (stream-json): the real headless runner runs it and the command is parsed out of the envelope", { timeout: 90_000 }, async () => {
    const id = "ways-struct-" + Date.now();
    const c = await new Connections(null, hooks(tmp(), fake("headless-json-call"))).connect({ id, name: "Fake structured", ready: true, version: "1" });
    expect(c.state).toBe("connected");
    expect(c.way?.plannedId).toMatch(/^headless-structured:/);
    expect(c.way?.parser).toMatch(/json/);
    expect(c.explain?.join(" ")).toMatch(/headless-structured/);
    drop(id);
  });

  it("exec-style structured events (--json): connected through the structured way too", { timeout: 90_000 }, async () => {
    const id = "ways-exec-" + Date.now();
    const c = await new Connections(null, hooks(tmp(), fake("exec-call"))).connect({ id, name: "Fake exec", ready: true, version: "1" });
    expect(c.state).toBe("connected");
    expect(c.way?.parser).toBe("ndjson");
    drop(id);
  });

  it("local HTTP server way: the connector runner starts the CLI's server, posts a chat completion, parses the command", { timeout: 90_000 }, async () => {
    const id = "ways-http-" + Date.now();
    const c = await new Connections(null, hooks(tmp(), fake("http-serve-call"))).connect({ id, name: "Fake server", ready: true, version: "1" });
    expect(c.state).toBe("connected");
    expect(c.transport).toBe("LOCAL-HTTP");
    expect(c.way?.connector).toBeDefined();
    expect(c.way?.plannedId).toMatch(/^http:/);
    drop(id);
  });

  it("MCP server way: the existing MCP client finds the prompt tool from its schema and parses the command", { timeout: 90_000 }, async () => {
    const id = "ways-mcp-" + Date.now();
    const c = await new Connections(null, hooks(tmp(), fake("mcp-call"))).connect({ id, name: "Fake mcp", ready: true, version: "1" });
    expect(c.state).toBe("connected");
    expect(c.transport).toBe("MCP-SERVER");
    expect(c.way?.plannedId).toMatch(/^mcp:/);
    const { closeAllMcpAgents } = await import("../src/router/mcp-agent.js");
    await closeAllMcpAgents();
    drop(id);
  });

  it("a CLI with an MCP server that has no prompt tool (tools only) is NOT reported as connected", { timeout: 90_000 }, async () => {
    const id = "ways-mcp-none-" + Date.now();
    const c = await new Connections(null, hooks(tmp(), fake("mcp"))).connect({ id, name: "Fake mcp tools", ready: true, version: "1" });
    expect(c.state).not.toBe("connected");
    const { closeAllMcpAgents } = await import("../src/router/mcp-agent.js");
    await closeAllMcpAgents();
    drop(id);
  });
});

/** A stand-in OpenAI-compatible endpoint (local-fixture): answers every chat completion with the same command. */
function standIn(reply: string): Promise<{ baseUrl: string; direct: () => number; close: () => Promise<void> }> {
  let n = 0;
  const server = http.createServer((rq, res) => {
    res.setHeader("content-type", "application/json");
    if (rq.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "stand-in-model" }] }));
    if (rq.url === "/health") return void res.end('{"status":"ok"}');
    if (rq.url === "/v1/chat/completions" && rq.method === "POST") {
      rq.resume();
      rq.on("end", () => {
        n++;
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
      });
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ baseUrl: "http://127.0.0.1:" + (server.address() as { port: number }).port + "/v1", direct: () => n, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) })));
}

describe("item 1: endpoint injection from the ladder (local-fixture: stand-in endpoint + fake CLI processes)", () => {
  const noKey: Runner = async function* () {
    yield { type: "text", text: "" };
    yield { type: "exit", code: 1, stderr: "error: no model endpoint configured" };
  };

  it("resolveLocalEndpoint: a running endpoint is chosen, nothing running is reported as 'no local endpoint' (never faked)", async () => {
    const ep = await standIn(CALL);
    const found = await resolveLocalEndpoint({ env: { HARNESS_LOCAL_ENDPOINT: ep.baseUrl } });
    expect(found.endpoint).toMatchObject({ baseUrl: ep.baseUrl, model: "stand-in-model" });
    await ep.close();
    // injected fetch that never answers: also the stack default is not reachable
    const none = await resolveLocalEndpoint({ env: {}, fetchFn: async () => { throw new Error("refused"); } });
    expect(none.endpoint).toBeNull();
    expect(none.reason).toMatch(/^no local endpoint/);
    // a non-loopback address is never used
    const remote = await resolveLocalEndpoint({ env: { HARNESS_LOCAL_ENDPOINT: "http://203.0.113.9/v1" }, fetchFn: async () => { throw new Error("refused"); } });
    expect(remote.endpoint).toBeNull();
    expect(remote.reason).toMatch(/not on this computer/);
  });

  it("the stack config's llama-cpp provider is the second choice", async () => {
    const ep = await standIn(CALL);
    const cfg = `models: { providers: { "llama-cpp": { baseUrl: "${ep.baseUrl}", api: "x", models: [] } } }`;
    const found = await resolveLocalEndpoint({ env: {}, configText: () => cfg });
    expect(found.endpoint?.source).toMatch(/stack config/);
    await ep.close();
  });

  it("counting relay: counts only inference requests the upstream answered", async () => {
    const ep = await standIn(CALL);
    const proxy = await startCountingProxy(ep.baseUrl);
    await fetch(proxy.baseUrl + "/models");
    expect(proxy.hits()).toBe(0);
    await fetch(proxy.baseUrl + "/chat/completions", { method: "POST", body: "{}" });
    expect(proxy.hits()).toBe(1);
    expect(ep.direct()).toBe(1);
    await proxy.close();
    await ep.close();
  });

  it("every other way failed, help documents a base-URL variable: the CLI is pointed at the endpoint and 'uses local model' is claimed because the counter moved", { timeout: 90_000 }, async () => {
    const ep = await standIn(CALL);
    const id = "ways-endpoint-" + Date.now();
    const dir = tmp();
    const conns = new Connections(null, { ...hooks(dir, fake("endpoint-env")), injectionDir: () => path.join(dir, "inject"), localEndpoint: () => resolveLocalEndpoint({ env: { HARNESS_LOCAL_ENDPOINT: ep.baseUrl } }) });
    const c = await conns.connect({ id, name: "Fake endpoint cli", ready: true, version: "1" });
    expect(c.state).toBe("connected");
    expect(c.localModel?.state).toBe("uses local model");
    expect(c.way?.inject?.env["FAKEAI_BASE_URL"]).toBe(ep.baseUrl); // the stored injection points at the real endpoint, not the counting relay
    expect(ep.direct()).toBeGreaterThan(0);
    expect(c.tried.some((t) => /local endpoint/.test(t.way) && t.ok)).toBe(true);
    await ep.close();
    drop(id);
  });

  it("no endpoint running: honest 'no local endpoint', the connection is NOT upgraded", { timeout: 90_000 }, async () => {
    const id = "ways-noendpoint-" + Date.now();
    const conns = new Connections(null, { ...hooks(tmp(), fake("endpoint-env")), localEndpoint: () => resolveLocalEndpoint({ env: {}, fetchFn: async () => { throw new Error("refused"); } }) });
    const c = await conns.connect({ id, name: "Fake endpoint cli", ready: true, version: "1" });
    expect(c.state).not.toBe("connected");
    expect(c.localModel?.state).toBe("no local endpoint");
    expect(c.localModel?.note).toMatch(/no local endpoint/);
    drop(id);
  });

  it("the CLI answers but its requests never reach the endpoint: counter did not move, NOT claimed", { timeout: 90_000 }, async () => {
    const ep = await standIn(CALL);
    const id = "ways-ignore-" + Date.now();
    // a stand-in runner that answers with a command but ignores the injected variables entirely (a CLI that ignores them)
    let n = 0;
    const ignoring: Runner = async function* () {
      n++;
      // first call: the normal way fails; later calls: it "answers" without touching the endpoint
      if (n === 1) {
        yield { type: "text", text: "" };
        yield { type: "exit", code: 1, stderr: "error: no model endpoint configured" };
        return;
      }
      yield { type: "text", text: CALL };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const conns = new Connections(null, { ...hooks(tmp(), fake("endpoint-env"), { run: ignoring }), localEndpoint: () => resolveLocalEndpoint({ env: { HARNESS_LOCAL_ENDPOINT: ep.baseUrl } }) });
    const c = await conns.connect({ id, name: "Fake endpoint cli", ready: true, version: "1" });
    expect(c.state).not.toBe("connected");
    expect(c.localModel?.state).toBe("not used");
    expect(c.localModel?.note).toMatch(/counter did not move/);
    expect(ep.direct()).toBe(0);
    await ep.close();
    drop(id);
    void noKey;
    void FAKES_JS;
  });
});
