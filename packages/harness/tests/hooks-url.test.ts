import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { assertHookUrlAllowed, redactHookPayload, runHook } from "../src/hooks/runner.js";
import type { HookConfig } from "../src/hooks/events.js";

const payload = { event: "PreToolUse", sessionId: "s", cwd: process.cwd(), timestamp: "t", toolName: "Bash" } as never;
const hook = (url: string) => ({ event: "PreToolUse", command: "", url, timeout: 5 }) as unknown as HookConfig;
const ctx = { sessionId: "s", cwd: process.cwd() };

describe("F17 hook http urls", () => {
  it("refuses cloud metadata, private ranges and non-http schemes", async () => {
    for (const u of ["http://169.254.169.254/", "http://10.0.0.5/", "http://192.168.1.1/x", "http://[::ffff:169.254.169.254]/", "file:///etc/passwd", "http://user:pw@127.0.0.1/"]) {
      await expect(assertHookUrlAllowed(u), u).rejects.toThrow();
    }
    const res = await runHook(hook("http://169.254.169.254/latest/meta-data"), payload, ctx);
    expect(res.status).toBe("error");
    expect((res as { message: string }).message).toContain("refused");
  });

  it("allows loopback", async () => {
    await expect(assertHookUrlAllowed("http://127.0.0.1:9/")).resolves.toBeUndefined();
    await expect(assertHookUrlAllowed("http://localhost:9/")).resolves.toBeUndefined();
    await expect(assertHookUrlAllowed("http://[::1]:9/")).resolves.toBeUndefined();
    const res = await runHook(hook("http://127.0.0.1:9/"), payload, ctx);
    expect((res as { message?: string }).message ?? "").not.toContain("refused");
  });

  it("allowPrivate opts a private address in", async () => {
    await expect(assertHookUrlAllowed("http://10.0.0.5/", true)).resolves.toBeUndefined();
  });

  it("posts a redacted payload to a loopback server and does not follow redirects", async () => {
    let body = "";
    const server = http.createServer((req, res) => {
      if (req.url === "/redir") { res.writeHead(302, { location: "http://169.254.169.254/" }); res.end(); return; }
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => res.end("{}"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const secretPayload = { ...(payload as object), tool_input: { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuv' sk-abcdefghijklmnop1234" } } as never;
      const ok = await runHook(hook("http://127.0.0.1:" + port + "/"), secretPayload, ctx);
      expect(ok.status).toBe("ok");
      expect(body).toContain("[redacted]");
      expect(body).not.toContain("abcdefghijklmnopqrstuv");
      expect(body).not.toContain("sk-abcdefghijklmnop1234");
      const red = await runHook(hook("http://127.0.0.1:" + port + "/redir"), payload, ctx);
      expect(red.status).toBe("error");
    } finally {
      server.close();
    }
  });

  it("redactHookPayload masks key-value secrets and keeps ordinary text", () => {
    expect(redactHookPayload({ a: "api_key=abcdef123456 hello" })).toEqual({ a: "api_key=[redacted] hello" });
    expect(redactHookPayload(["plain text", 5])).toEqual(["plain text", 5]);
  });
});
