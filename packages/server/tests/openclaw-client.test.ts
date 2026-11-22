/** OpenClawClient against the fake Gateway: auth, loopback refusal, 404, timeout, malformed answers, token hygiene. */
import { afterEach, describe, expect, it } from "vitest";
import { OpenClawClient, OpenClawError } from "../src/openclaw/client.js";
import { checkBaseUrl } from "../src/openclaw/config.js";
import { startFakeGateway, type FakeGateway } from "./openclaw-fake-gateway.js";

let gw: FakeGateway | null = null;
afterEach(async () => {
  await gw?.close();
  gw = null;
});

const clientFor = (g: FakeGateway, token: string | null = g.token, extra: Partial<ConstructorParameters<typeof OpenClawClient>[0]> = {}) =>
  new OpenClawClient({ baseUrl: g.url, getToken: async () => token, timeoutMs: 2_000, ...extra });

describe("OpenClawClient", () => {
  it("sends the bearer token on authenticated calls and none on /healthz", async () => {
    gw = await startFakeGateway();
    const c = clientFor(gw);
    expect((await c.health()).ok).toBe(true);
    expect(gw.requests.at(-1)!.headers.authorization).toBeUndefined();
    expect(await c.models()).toEqual([{ id: "openclaw" }, { id: "openclaw/default" }]);
    expect(gw.requests.at(-1)!.headers.authorization).toBe("Bearer " + gw.token);
  });

  it("reports a wrong token as an auth error", async () => {
    gw = await startFakeGateway();
    await expect(clientFor(gw, "wrong-token-value").models()).rejects.toMatchObject({ kind: "auth", status: 401 });
  });

  it("refuses a non-loopback host without calling out, unless explicitly allowed", async () => {
    let called = 0;
    const fetchImpl = (async () => { called++; return new Response(JSON.stringify({ data: [] }), { status: 200 }); }) as typeof fetch;
    const remote = new OpenClawClient({ baseUrl: "http://gateway.example.com:18789", getToken: async () => "secret-secret", fetchImpl });
    await expect(remote.models()).rejects.toMatchObject({ kind: "config" });
    expect((await remote.health()).ok).toBe(false);
    expect(called).toBe(0);
    const allowed = new OpenClawClient({ baseUrl: "http://gateway.example.com:18789", getToken: async () => "secret-secret", allowRemote: true, fetchImpl });
    await expect(allowed.models()).resolves.toEqual([]);
    expect(called).toBe(1);
    for (const ok of ["http://127.0.0.1:18789", "http://localhost:18789", "http://[::1]:18789", "http://127.0.0.2:1"]) expect(checkBaseUrl(ok, false).ok).toBe(true);
    for (const bad of ["http://10.0.0.5:1", "http://127.0.0.1.evil.com:1", "ftp://127.0.0.1", "http://user:pw@127.0.0.1:1", "nonsense"]) expect(checkBaseUrl(bad, false).ok).toBe(false);
  });

  it("maps a 404 from /tools/invoke to tool-not-allowed", async () => {
    gw = await startFakeGateway({ allowedTools: [] });
    await expect(clientFor(gw).invokeTool("decision_evaluate", { state: null, questions: {} })).rejects.toMatchObject({ kind: "not_allowed", status: 404 });
  });

  it("times out and honours cancellation", async () => {
    gw = await startFakeGateway({ invokeDelayMs: 1_500 });
    const c = clientFor(gw);
    await expect(c.invokeTool("decision_evaluate", {}, { timeoutMs: 100 })).rejects.toMatchObject({ kind: "timeout" });
    const ac = new AbortController();
    const p = c.invokeTool("decision_evaluate", {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });

  it("rejects malformed tool and model answers as protocol errors", async () => {
    gw = await startFakeGateway({ shape: "garbage-body" });
    await expect(clientFor(gw).invokeTool("decision_evaluate", {})).rejects.toMatchObject({ kind: "protocol" });
    const bad = new OpenClawClient({ baseUrl: "http://127.0.0.1:1", getToken: async () => "tok-tok-tok", fetchImpl: (async () => new Response(JSON.stringify({ ok: false }), { status: 200 })) as typeof fetch });
    await expect(bad.invokeTool("x", {})).rejects.toMatchObject({ kind: "protocol" });
    const noData = new OpenClawClient({ baseUrl: "http://127.0.0.1:1", getToken: async () => "tok-tok-tok", fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch });
    await expect(noData.models()).rejects.toMatchObject({ kind: "protocol" });
  });

  it("never puts the token in an error message, even when the server echoes it", async () => {
    gw = await startFakeGateway({ token: "super-secret-token-abc123", leakInErrors: "super-secret-token-abc123 and Bearer super-secret-token-abc123" });
    const c = clientFor(gw);
    for (const call of [() => c.models(), () => c.invokeTool("decision_evaluate", {})]) {
      const err = (await call().catch((e: unknown) => e)) as OpenClawError;
      expect(err).toBeInstanceOf(OpenClawError);
      expect(err.message).not.toContain("super-secret-token-abc123");
      expect(JSON.stringify(err)).not.toContain("super-secret-token-abc123");
    }
    // A connection failure message does not carry it either.
    const dead = new OpenClawClient({ baseUrl: "http://127.0.0.1:9", getToken: async () => "super-secret-token-abc123", timeoutMs: 500 });
    const err = (await dead.models().catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain("super-secret-token-abc123");
  });

  it("retries a GET once after a connection failure but never a POST", async () => {
    let gets = 0;
    let posts = 0;
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      if (init?.method === "POST") { posts++; throw new TypeError("fetch failed"); }
      gets++;
      if (gets === 1) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ data: [{ id: "openclaw" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const c = new OpenClawClient({ baseUrl: "http://127.0.0.1:18789", getToken: async () => "tok-tok-tok", fetchImpl });
    await expect(c.models()).resolves.toEqual([{ id: "openclaw" }]);
    expect(gets).toBe(2);
    await expect(c.invokeTool("decision_evaluate", {})).rejects.toMatchObject({ kind: "network" });
    expect(posts).toBe(1);
  });
});
