/**
 * Phase 6 auth suite (spec 15 §S7): loopback Host enforcement, Origin
 * allowlisting, bearer-token mode with constant-time comparison and per-IP
 * failure lockout, plus the API integration points.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuthGuard, createAuthHook, isLoopbackAddress } from "../src/middleware/auth.js";
import { ApiError } from "../src/errors.js";
import { makeTestApp, makeWorkspace, type TestApp } from "./helpers.js";

interface FakeRequest {
  headers: Record<string, string | undefined>;
  method: string;
  url: string;
  ip: string;
}

async function run(guard: AuthGuard, request: Partial<FakeRequest>): Promise<ApiError | null> {
  const fake: FakeRequest = {
    headers: request.headers ?? {},
    method: request.method ?? "GET",
    url: request.url ?? "/api/sessions",
    ip: request.ip ?? "127.0.0.1",
  };
  try {
    await guard.hook(fake as unknown as FastifyRequest, {} as FastifyReply);
    return null;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
}

describe("AuthGuard", () => {
  it("identifies loopback bind addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("localhost")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress(undefined)).toBe(true);
    expect(isLoopbackAddress("192.168.1.10")).toBe(false);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);
  });

  it("rejects a non-loopback Host when bound to loopback", async () => {
    const guard = new AuthGuard({ loopbackOnly: true });
    const error = await run(guard, { headers: { host: "evil.example.com" } });
    expect(error?.statusCode).toBe(403);
    expect(error?.code).toBe("auth.forbidden");
    expect(await run(guard, { headers: { host: "127.0.0.1:4747" } })).toBeNull();
  });

  it("allows loopback origins and allowlisted origins only", async () => {
    const guard = new AuthGuard({ loopbackOnly: true, allowedOrigins: ["https://ui.example.com"] });
    expect(await run(guard, { headers: { host: "localhost:4747", origin: "http://localhost:5173" } })).toBeNull();
    expect(
      await run(guard, { headers: { host: "localhost", origin: "https://ui.example.com" } }),
    ).toBeNull();
    const blocked = await run(guard, { headers: { host: "localhost", origin: "https://evil.example.com" } });
    expect(blocked?.statusCode).toBe(403);
  });

  it("refuses to start non-loopback without a token", () => {
    expect(() => new AuthGuard({ loopbackOnly: false })).toThrow(/non-loopback/);
    expect(() => new AuthGuard({ loopbackOnly: false, token: "t" })).not.toThrow();
  });

  it("requires a bearer token but exempts health and preflight", async () => {
    const guard = new AuthGuard({ token: "top-secret" });
    expect((await run(guard, {}))?.statusCode).toBe(401);
    expect((await run(guard, { headers: { authorization: "Bearer nope" } }))?.statusCode).toBe(401);
    expect(await run(guard, { headers: { authorization: "Bearer top-secret" } })).toBeNull();
    expect(await run(guard, { url: "/api/health" })).toBeNull();
    expect(await run(guard, { url: "/api/health?verbose=1" })).toBeNull();
    expect(await run(guard, { method: "OPTIONS" })).toBeNull();
  });

  it("locks out an address after repeated failures", async () => {
    let now = 0;
    const guard = new AuthGuard({ token: "right", maxFailures: 2, windowMs: 1_000, now: () => now });
    expect((await run(guard, { headers: { authorization: "Bearer wrong" } }))?.statusCode).toBe(401);
    expect((await run(guard, { headers: { authorization: "Bearer wrong" } }))?.statusCode).toBe(401);

    const locked = await run(guard, { headers: { authorization: "Bearer right" } });
    expect(locked?.statusCode).toBe(401);
    expect(locked?.message).toMatch(/too many/i);

    now = 2_000; // window elapsed
    expect(await run(guard, { headers: { authorization: "Bearer right" } })).toBeNull();
  });

  it("exposes a standalone hook factory", async () => {
    const hook = createAuthHook({ token: "abc" });
    await expect(
      hook(
        { headers: {}, method: "GET", url: "/api/sessions" } as unknown as FastifyRequest,
        {} as FastifyReply,
      ),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

describe("token-protected app", () => {
  const secured: TestApp = makeTestApp({ authToken: "integration-token", workspace: makeWorkspace() });

  afterAll(async () => {
    await secured.app.close();
  });

  it("keeps health open and protects /api routes", async () => {
    const health = await secured.app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);

    const denied = await secured.app.inject({ method: "GET", url: "/api/sessions" });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers["www-authenticate"]).toContain("Bearer");
    expect(denied.json()).toMatchObject({ error: { code: "auth.unauthorized" } });

    const allowed = await secured.app.inject({
      method: "GET",
      url: "/api/sessions",
      headers: { authorization: "Bearer integration-token" },
    });
    expect(allowed.statusCode).toBe(200);
  });

  it("rejects a spoofed Host header", async () => {
    const response = await secured.app.inject({
      method: "GET",
      url: "/api/health",
      headers: { host: "attacker.example.com" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "auth.forbidden" } });
  });
});
