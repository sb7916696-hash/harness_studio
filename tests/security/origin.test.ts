/**
 * S7 — the server binds strictly to 127.0.0.1 by default, validates Host and
 * Origin (DNS-rebinding / CSRF), and requires a bearer token off loopback.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { AuthGuard, isLoopbackAddress } from "@harness-studio/server";
import { startSecurityServer } from "./_helpers.js";

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Node fetch cannot set a forged Host header, so drive http.request directly. */
function rawRequest(
  port: number,
  pathname: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function falseRequest(headers: Record<string, string>, options: { method?: string; url?: string; ip?: string } = {}) {
  return {
    headers,
    method: options.method ?? "GET",
    url: options.url ?? "/api/sessions",
    ip: options.ip ?? "127.0.0.1",
  };
}

describe("S7 origin and binding", () => {
  it("binds to 127.0.0.1 and serves loopback traffic", async () => {
    const server = await startSecurityServer();
    try {
      const address = server.app.server.address() as AddressInfo;
      expect(address.address).toBe("127.0.0.1");
      const health = await rawRequest(server.port, "/api/health", {
        headers: { host: "127.0.0.1:" + server.port },
      });
      expect(health.status).toBe(200);
      expect(health.body).toContain('"ok"');
    } finally {
      await server.close();
    }
  });

  it("rejects a non-loopback Host header (DNS rebinding)", async () => {
    const server = await startSecurityServer();
    try {
      const forged = await rawRequest(server.port, "/api/health", {
        headers: { host: "attacker.example.com" },
      });
      expect(forged.status).toBe(403);
      expect(forged.body).toContain("loopback");

      const wildcard = await rawRequest(server.port, "/api/health", {
        headers: { host: "0.0.0.0:" + server.port },
      });
      expect(wildcard.status).toBe(403);
    } finally {
      await server.close();
    }
  });

  it("rejects a cross-site Origin but allows loopback dev origins", async () => {
    const server = await startSecurityServer({ allowedOrigins: ["https://studio.example.com"] });
    try {
      const evil = await rawRequest(server.port, "/api/health", {
        headers: { host: "127.0.0.1:" + server.port, origin: "https://evil.example.com" },
      });
      expect(evil.status).toBe(403);
      expect(evil.body).toContain("Origin");

      const dev = await rawRequest(server.port, "/api/health", {
        headers: { host: "127.0.0.1:" + server.port, origin: "http://localhost:5173" },
      });
      expect(dev.status).toBe(200);

      const ipv6 = await rawRequest(server.port, "/api/health", {
        headers: { host: "[::1]:" + server.port, origin: "http://[::1]:5173" },
      });
      expect(ipv6.status).toBe(200);

      const allowlisted = await rawRequest(server.port, "/api/health", {
        headers: { host: "127.0.0.1:" + server.port, origin: "https://studio.example.com" },
      });
      expect(allowlisted.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("requires a bearer token on /api/* but not /api/health or OPTIONS", async () => {
    const token = "sec-token-" + "a".repeat(24);
    const server = await startSecurityServer({ authToken: token });
    try {
      const headers = { host: "127.0.0.1:" + server.port };
      expect((await rawRequest(server.port, "/api/health", { headers })).status).toBe(200);

      const missing = await rawRequest(server.port, "/api/sessions", { headers });
      expect(missing.status).toBe(401);
      expect(missing.body).not.toContain(token);

      const wrong = await rawRequest(server.port, "/api/sessions", {
        headers: { ...headers, authorization: "Bearer " + "z".repeat(32) },
      });
      expect(wrong.status).toBe(401);

      const ok = await rawRequest(server.port, "/api/sessions", {
        headers: { ...headers, authorization: "Bearer " + token },
      });
      expect(ok.status).toBe(200);

      const preflight = await rawRequest(server.port, "/api/sessions", {
        method: "OPTIONS",
        headers: { ...headers, origin: "http://localhost:5173", "access-control-request-method": "GET" },
      });
      expect(preflight.status).toBeLessThan(400);
    } finally {
      await server.close();
    }
  });

  it("refuses a non-loopback bind without a token and rate-limits guessing", async () => {
    expect(() => new AuthGuard({ loopbackOnly: false })).toThrow(/non-loopback without an auth token/);
    expect(() => new AuthGuard({ loopbackOnly: false, token: "x".repeat(24) })).not.toThrow();

    let now = 1_000;
    const guard = new AuthGuard({
      token: "super-secret-token",
      loopbackOnly: true,
      maxFailures: 3,
      windowMs: 60_000,
      now: () => now,
    });
    const request = (authorization?: string) =>
      falseRequest(
        authorization === undefined ? {} : { authorization: "Bearer " + authorization },
        { ip: "127.0.0.1" },
      ) as unknown as never;

    await expect(guard.hook(request("wrong-1"), {} as never)).rejects.toThrow(/Invalid bearer token/);
    await expect(guard.hook(request("wrong-2"), {} as never)).rejects.toThrow(/Invalid bearer token/);
    await expect(guard.hook(request("wrong-3"), {} as never)).rejects.toThrow(/Invalid bearer token/);
    // The fourth attempt is refused before the token comparison runs.
    await expect(guard.hook(request("super-secret-token"), {} as never)).rejects.toThrow(
      /Too many failed authentication attempts/,
    );
    // After the window resets, the correct token is accepted again.
    now += 61_000;
    await expect(guard.hook(request("super-secret-token"), {} as never)).resolves.toBeUndefined();
  });

  it("classifies loopback addresses narrowly", () => {
    for (const host of ["127.0.0.1", "localhost", "LOCALHOST:4747", "[::1]", "::1", "127.0.0.1:9999"]) {
      expect(isLoopbackAddress(host), host).toBe(true);
    }
    for (const host of ["0.0.0.0", "192.168.1.10", "evil.example.com", "127.0.0.1.evil.com", "[::]"]) {
      expect(isLoopbackAddress(host), host).toBe(false);
    }
  });
});
