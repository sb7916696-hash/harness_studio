/**
 * S3 — the global redactor scrubs raw API keys from thrown provider errors,
 * SSE error events, log files and HTTP error bodies.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "@harness-studio/harness";
import {
  ApiError,
  Redactor,
  SseHub,
  buildApp,
  createLogger,
  formatLogLine,
  globalRedactor,
} from "@harness-studio/server";
import { createDefaultRegistry } from "@harness-studio/providers";
import { makeWorkspace, tempRoot } from "./_helpers.js";

const ANTHROPIC_KEY = "sk-ant-api03-" + "b".repeat(48);
const OPENAI_KEY = "sk-proj-" + "c".repeat(40);
const GITHUB_KEY = "ghp_" + "d".repeat(36);
const BEARER = "Bearer " + "e".repeat(40);

describe("S3 redactor", () => {
  it("scrubs known secret values and provider token shapes", () => {
    const redactor = new Redactor();
    const custom = "my-company-secret-" + "f".repeat(20);
    redactor.addSecret(custom);

    const text =
      "anthropic=" + ANTHROPIC_KEY +
      " openai=" + OPENAI_KEY +
      " github=" + GITHUB_KEY +
      " header=" + BEARER +
      " custom=" + custom;

    const out = redactor.redact(text);
    for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, GITHUB_KEY, BEARER, custom]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("[REDACTED]");
    // Short strings are not registered: literal scrubbing must not eat prose.
    redactor.addSecret("abc");
    expect(redactor.redact("abcdef")).toBe("abcdef");
  });

  it("scrubs nested objects and thrown provider errors", () => {
    const redactor = new Redactor();
    const err = new Error("401 invalid api key: " + ANTHROPIC_KEY);
    expect(redactor.scrubError(err)).not.toContain(ANTHROPIC_KEY);
    expect(redactor.scrubError("openai said " + OPENAI_KEY)).not.toContain(OPENAI_KEY);

    const payload = {
      type: "error",
      error: { message: "auth failed with " + OPENAI_KEY, headers: ["authorization", BEARER] },
      nested: [{ deep: "github " + GITHUB_KEY }],
      count: 3,
      ok: true,
      nothing: null,
    };
    const scrubbed = redactor.redactObject(payload);
    const json = JSON.stringify(scrubbed);
    expect(json).not.toContain(OPENAI_KEY);
    expect(json).not.toContain(GITHUB_KEY);
    expect(json).not.toContain(BEARER);
    // Non-string leaves survive untouched.
    expect(scrubbed.count).toBe(3);
    expect(scrubbed.ok).toBe(true);
    expect(scrubbed.nothing).toBeNull();
  });

  it("writes redacted log lines to the opt-in log file", () => {
    const root = tempRoot("harness-redactor-log-");
    const logFile = path.join(root, "logs", "harness.log");
    const lines: string[] = [];
    const logger = createLogger({
      logFile,
      redactor: globalRedactor,
      console: { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) },
    });

    logger("error", "provider failed: key=" + ANTHROPIC_KEY + " token=" + GITHUB_KEY);
    logger("warn", "retrying with " + OPENAI_KEY);

    const onDisk = fs.readFileSync(logFile, "utf-8");
    for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, GITHUB_KEY]) {
      expect(onDisk).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(secret);
    }
    expect(onDisk).toContain("[REDACTED]");
    expect(onDisk.trim().split("\n")).toHaveLength(2);
    expect(formatLogLine("info", "x=" + ANTHROPIC_KEY)).not.toContain(ANTHROPIC_KEY);
    // Log file is owner-only where the platform supports it.
    if (process.platform !== "win32") {
      expect(fs.statSync(logFile).mode & 0o077).toBe(0);
    }
  });

  it("scrubs SSE events before they reach a socket or SQLite", async () => {
    const root = tempRoot("harness-redactor-sse-");
    const workspace = makeWorkspace(root);
    const store = new SessionStore(path.join(root, "harness.db"));
    try {
      store.createSession({
        id: "ses_redact",
        workspace,
        title: "redact",
        mode: "default",
      });
      const hub = new SseHub({ store, heartbeatMs: 0 });
      hub.publish("ses_redact", "error", {
        type: "error",
        error: { code: "provider.auth", message: "invalid key " + ANTHROPIC_KEY, details: OPENAI_KEY },
      });

      const received: Array<{ event: string; data: unknown }> = [];
      await hub.attach("ses_redact", {
        send: (event, data) => received.push({ event, data }),
      }, { lastEventId: 0 });

      const wire = JSON.stringify(received);
      expect(wire).not.toContain(ANTHROPIC_KEY);
      expect(wire).not.toContain(OPENAI_KEY);
      expect(wire).toContain("[REDACTED]");

      const persisted = JSON.stringify(store.listEventsAfter("ses_redact", 0));
      expect(persisted).not.toContain(ANTHROPIC_KEY);
      expect(persisted).not.toContain(OPENAI_KEY);
      hub.shutdown();
    } finally {
      store.close();
    }
  });

  it("scrubs ApiError bodies rendered by the HTTP error handler", async () => {
    const root = tempRoot("harness-redactor-http-");
    const workspace = makeWorkspace(root);
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const { app } = buildApp({
      workspaceRoot: workspace,
      host: "127.0.0.1",
      port: 0,
      version: "0.1.0",
      dataDir,
      userHome: path.join(root, "home"),
      dbPath: path.join(dataDir, "harness.db"),
      heartbeatMs: 0,
      registry: createDefaultRegistry(),
      log: () => undefined,
    });
    app.get("/api/_probe/boom", async () => {
      throw new ApiError(502, "provider.error", "upstream rejected key " + ANTHROPIC_KEY, {
        authorization: BEARER,
        keys: [OPENAI_KEY],
      });
    });
    try {
      const res = await app.inject({ method: "GET", url: "/api/_probe/boom" });
      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain(ANTHROPIC_KEY);
      expect(res.body).not.toContain(OPENAI_KEY);
      expect(res.body).not.toContain(BEARER);
      expect(res.body).toContain("[REDACTED]");
      const parsed = res.json() as { error: { code: string } };
      expect(parsed.error.code).toBe("provider.error");
    } finally {
      await app.close();
    }
  });
});
