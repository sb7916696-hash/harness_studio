/**
 * Phase 6 contract suite (master §10.1): every REST endpoint, happy path plus
 * its documented error status. Responses are additionally validated by the
 * server's own `sendParsed`, so a contract drift fails as a 500
 * `internal.contract` — these assertions would catch it.
 */
import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  createMockSession,
  errorCode,
  makeTestApp,
  makeWorkspace,
  textScript,
  waitFor,
  type TestApp,
} from "./helpers.js";

const app: TestApp = makeTestApp({
  scripts: [
    ...textScript("Hello from the mock harness."),
    ...textScript("Second answer."),
    ...textScript("Compaction summary placeholder.", 40, 10),
  ],
});

afterAll(async () => {
  await app.app.close();
});

async function detail(id: string): Promise<Record<string, unknown>> {
  const response = await app.app.inject({ method: "GET", url: `/api/sessions/${id}` });
  expect(response.statusCode).toBe(200);
  return response.json() as Record<string, unknown>;
}

describe("health & workspace", () => {
  it("GET /api/health reports version, workspace and backends", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(typeof body.version).toBe("string");
    expect(body.workspace).toBe(app.workspace);
    expect(["os-keyring", "encrypted-file", "unavailable"]).toContain(body.keyringBackend);
    expect(typeof body.ripgrep).toBe("boolean");
    expect(body.uptimeMs).toBeGreaterThanOrEqual(0);
  });

  it("GET /api/workspace reports the active directory and docs", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/workspace" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body.path).toBe(app.workspace);
    expect(body.agentsMd).toBe(true);
    expect(body.claudeMd).toBe(false);
  });

  it("PUT /api/workspace switches directories and rejects missing ones", async () => {
    const next = makeWorkspace();
    const ok = await app.app.inject({
      method: "PUT",
      url: "/api/workspace",
      payload: { path: next },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { path: string }).path).toBe(path.resolve(next));

    // Sessions must follow the directory they are created for, and the list is
    // scoped to the active workspace.
    const session = await createMockSession(app, { workspacePath: next });
    const sessionDetail = await detail(session);
    expect(sessionDetail.workspace).toBe(path.resolve(next));

    const scoped = await app.app.inject({ method: "GET", url: "/api/sessions" });
    const scopedIds = (scoped.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id);
    expect(scopedIds).toContain(session);

    const original = await app.app.inject({
      method: "GET",
      url: `/api/sessions?workspace=${encodeURIComponent(app.workspace)}`,
    });
    const originalIds = (original.json() as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id);
    expect(originalIds).not.toContain(session);

    const missing = path.join(next, "does-not-exist");
    const bad = await app.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: missing } });
    expect(bad.statusCode).toBe(409);
    expect(errorCode(bad.body)).toBe("workspace.not_found");

    const back = await app.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: app.workspace } });
    expect(back.statusCode).toBe(200);
  });

  it("GET /api/workspace/files fuzzy-matches the @ menu", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/workspace/files?q=alpha&limit=5" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { files: Array<{ path: string; type: string }> };
    expect(body.files.length).toBeGreaterThan(0);
    expect(body.files[0]?.path).toContain("alpha");
    expect(body.files[0]?.type).toBe("file");

    const symbols = await app.app.inject({ method: "GET", url: "/api/workspace/files?q=beta&limit=5" });
    expect(symbols.statusCode).toBe(200);
  });

  it("GET /api/workspace/files rejects an out-of-range limit", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/workspace/files?limit=500" });
    expect(response.statusCode).toBe(400);
  });
});

describe("sessions", () => {
  it("creates, lists, hydrates, patches and deletes a session", async () => {
    const id = await createMockSession(app, { title: "Contract session" });

    const list = await app.app.inject({ method: "GET", url: "/api/sessions" });
    expect(list.statusCode).toBe(200);
    const sessions = (list.json() as { sessions: Array<{ id: string }> }).sessions;
    expect(sessions.some((s) => s.id === id)).toBe(true);

    const hydrated = await detail(id);
    expect(hydrated.id).toBe(id);
    expect(hydrated.title).toBe("Contract session");
    expect(Array.isArray(hydrated.messages)).toBe(true);
    expect(Array.isArray(hydrated.pendingApprovals)).toBe(true);
    expect(Array.isArray(hydrated.checkpoints)).toBe(true);

    const patched = await app.app.inject({
      method: "PATCH",
      url: `/api/sessions/${id}`,
      payload: { title: "Renamed", mode: "plan", agentName: "general-purpose" },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { ok: boolean }).ok).toBe(true);

    const afterPatch = await detail(id);
    expect(afterPatch.title).toBe("Renamed");
    expect(afterPatch.mode).toBe("plan");
    expect(afterPatch.agentName).toBe("general-purpose");

    const deleted = await app.app.inject({ method: "DELETE", url: `/api/sessions/${id}` });
    expect(deleted.statusCode).toBe(200);
    expect((deleted.json() as { ok: boolean }).ok).toBe(true);

    const gone = await app.app.inject({ method: "GET", url: `/api/sessions/${id}` });
    expect(gone.statusCode).toBe(404);
    expect(errorCode(gone.body)).toBe("not_found");
  });

  it("validates create bodies and unknown ids", async () => {
    const bad = await app.app.inject({ method: "POST", url: "/api/sessions", payload: {} });
    expect(bad.statusCode).toBe(400);

    const missing = await app.app.inject({ method: "GET", url: "/api/sessions/nope" });
    expect(missing.statusCode).toBe(404);
  });

  it("runs a turn, persists messages/usage, then forks from a message", async () => {
    const id = await createMockSession(app, { title: "Turn session" });

    const submitted = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/messages`,
      payload: { content: "Say hello." },
    });
    expect(submitted.statusCode).toBe(202);
    const { turnId } = submitted.json() as { turnId: string };
    expect(turnId).toMatch(/^turn_/);

    await waitFor(
      async () => (await detail(id)).messages as unknown[],
      (messages) => messages.length >= 2,
      10_000,
      "turn to persist messages",
    );
    const hydrated = await detail(id);
    expect(hydrated.busy).toBe(false);
    const messages = hydrated.messages as Array<{ role: string }>;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    const usage = hydrated.usage as { inputTokens: number; outputTokens: number };
    expect(usage.inputTokens).toBeGreaterThan(0);

    const fork = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/fork`,
      payload: { fromMessageId: (messages[0] as unknown as { id: string }).id },
    });
    expect(fork.statusCode).toBe(201);
    const forkId = (fork.json() as { id: string }).id;
    expect(forkId).not.toBe(id);
    const forked = await detail(forkId);
    expect((forked.messages as unknown[]).length).toBe(1);

    const badFork = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/fork`,
      payload: { fromMessageId: "missing" },
    });
    expect(badFork.statusCode).toBe(404);
  });

  it("runs builtin slash commands inline and rejects unknown ones", async () => {
    const id = await createMockSession(app);

    const help = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/messages`,
      payload: { content: "/help" },
    });
    expect(help.statusCode).toBe(202);
    expect((help.json() as { turnId: string }).turnId).toMatch(/^cmd_/);

    const unknown = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/messages`,
      payload: { content: "/definitely-not-a-command" },
    });
    expect(unknown.statusCode).toBe(400);

    const empty = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/messages`,
      payload: { content: "   " },
    });
    expect(empty.statusCode).toBe(400);
  });

  it("compacts a session on demand", async () => {
    const id = await createMockSession(app);
    await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/messages`,
      payload: { content: "First turn for compaction." },
    });
    await waitFor(
      async () => (await detail(id)).messages as unknown[],
      (messages) => messages.length >= 2,
      10_000,
      "first turn",
    );

    const compacted = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/compact`,
      payload: { focusInstructions: "keep decisions" },
    });
    expect(compacted.statusCode).toBe(200);
    const body = compacted.json() as Record<string, unknown>;
    expect(typeof body.beforeTokens).toBe("number");
    expect(typeof body.afterTokens).toBe("number");
    expect(typeof body.droppedMessages).toBe("number");
  });

  it("rejects reverting to an unknown checkpoint", async () => {
    const id = await createMockSession(app);
    const response = await app.app.inject({
      method: "POST",
      url: `/api/sessions/${id}/revert`,
      payload: { checkpointId: "ckpt_missing" },
    });
    expect(response.statusCode).toBe(404);
  });

  it("resolves unknown approvals and questions with 404", async () => {
    const permission = await app.app.inject({
      method: "POST",
      url: "/api/permissions/req_missing",
      payload: { decision: "allow_once" },
    });
    expect(permission.statusCode).toBe(404);

    const question = await app.app.inject({
      method: "POST",
      url: "/api/questions/q_missing",
      payload: { answers: { choice: "yes" } },
    });
    expect(question.statusCode).toBe(404);

    const invalid = await app.app.inject({
      method: "POST",
      url: "/api/permissions/req_missing",
      payload: { decision: "maybe" },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("providers", () => {
  it("lists providers with key hints and model capabilities", async () => {
    await app.app.inject({
      method: "POST",
      url: "/api/vault/keys",
      payload: { keyId: "provider:anthropic", secret: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz" },
    });

    const response = await app.app.inject({ method: "GET", url: "/api/providers" });
    expect(response.statusCode).toBe(200);
    const { providers } = response.json() as {
      providers: Array<{ id: string; status: string; keyHint: string | null; models: unknown[] }>;
    };
    const anthropic = providers.find((p) => p.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic?.keyHint).not.toBeNull();
    expect(anthropic?.keyHint).not.toContain("abcdefghijklmnop");
    expect(anthropic?.models.length).toBeGreaterThan(0);

    // Runs on the user's own machine, so it needs no key: connected while its program runs, else "offline".
    expect(["connected", "offline"]).toContain(providers.find((p) => p.id === "ollama")?.status);
  });

  it("shows a program on this computer as connected only while it runs", async () => {
    const { createServer } = await import("node:net");
    const local = createServer();
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const port = (local.address() as { port: number }).port;
    const before = process.env.OLLAMA_HOST;
    const status = async () => ((await app.app.inject({ method: "GET", url: "/api/providers" })).json() as { providers: Array<{ id: string; status: string }> }).providers.find((p) => p.id === "ollama")?.status;
    try {
      process.env.OLLAMA_HOST = "http://127.0.0.1:" + port;
      expect(await status()).toBe("connected");
      await new Promise<void>((resolve) => local.close(() => resolve()));
      process.env.OLLAMA_HOST = "http://127.0.0.1:1"; // another port: the last answer is kept for a few seconds
      expect(await status()).toBe("offline");
    } finally {
      if (before === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = before;
    }
  });

  it("pings a provider and records the result", async () => {
    const response = await app.app.inject({
      method: "POST",
      url: "/api/providers/mock/test",
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { ok: boolean }).ok).toBe(true);

    const unknown = await app.app.inject({ method: "POST", url: "/api/providers/nope/test", payload: {} });
    expect(unknown.statusCode).toBe(404);
  });

  it("creates then updates a custom OpenAI-compatible profile", async () => {
    const payload = {
      id: "local-llm",
      displayName: "Local LLM",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKeyEnv: "provider:local-llm",
      models: [{ id: "local-llm/llama", contextWindow: 8192 }],
    };
    const created = await app.app.inject({ method: "POST", url: "/api/providers/custom", payload });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ id: "local-llm", created: true });

    const updated = await app.app.inject({ method: "POST", url: "/api/providers/custom", payload });
    expect(updated.statusCode).toBe(200);
    expect((updated.json() as { created: boolean }).created).toBe(false);

    const list = await app.app.inject({ method: "GET", url: "/api/providers" });
    const ids = (list.json() as { providers: Array<{ id: string }> }).providers.map((p) => p.id);
    expect(ids).toContain("local-llm");

    const invalid = await app.app.inject({
      method: "POST",
      url: "/api/providers/custom",
      payload: { ...payload, baseUrl: "not-a-url" },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("vault", () => {
  it("writes, lists, and deletes secrets without ever returning them", async () => {
    const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
    const write = await app.app.inject({
      method: "POST",
      url: "/api/vault/keys",
      payload: { keyId: "provider:openai", secret },
    });
    expect(write.statusCode).toBe(201);
    const written = write.json() as { keyId: string; configured: boolean; hint: string; storageBackend: string };
    expect(written.configured).toBe(true);
    expect(written.storageBackend).toBe("os-keyring");
    expect(write.body).not.toContain(secret);
    expect(written.hint).not.toContain(secret.slice(8, 20));

    const list = await app.app.inject({ method: "GET", url: "/api/vault/keys" });
    expect(list.statusCode).toBe(200);
    const keys = (list.json() as { keys: Array<{ keyId: string; hint: string }> }).keys;
    expect(keys.find((k) => k.keyId === "provider:openai")?.hint).toBe(written.hint);
    expect(list.body).not.toContain(secret);

    const removed = await app.app.inject({ method: "DELETE", url: "/api/vault/keys/provider:openai" });
    expect(removed.statusCode).toBe(200);

    const again = await app.app.inject({ method: "DELETE", url: "/api/vault/keys/provider:openai" });
    expect(again.statusCode).toBe(404);
  });

  it("rejects malformed key ids and empty secrets", async () => {
    const badId = await app.app.inject({
      method: "POST",
      url: "/api/vault/keys",
      payload: { keyId: "not-a-key-id", secret: "x" },
    });
    expect(badId.statusCode).toBe(400);

    const empty = await app.app.inject({
      method: "POST",
      url: "/api/vault/keys",
      payload: { keyId: "provider:anthropic", secret: "" },
    });
    expect(empty.statusCode).toBe(400);
  });
});

describe("mcp", () => {
  it("lists servers and manages their lifecycle", async () => {
    const empty = await app.app.inject({ method: "GET", url: "/api/mcp" });
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as { servers: unknown[] }).servers).toEqual([]);

    // A command that does not exist must surface as a server error, not a 500.
    const added = await app.app.inject({
      method: "POST",
      url: "/api/mcp",
      payload: { name: "broken", type: "stdio", command: "definitely-not-a-real-binary", args: [] },
    });
    expect(added.statusCode).toBe(201);
    const server = added.json() as { name: string; status: string; tools: unknown[] };
    expect(server.name).toBe("broken");
    expect(["error", "connecting", "disabled"]).toContain(server.status);

    const listed = await app.app.inject({ method: "GET", url: "/api/mcp" });
    const names = (listed.json() as { servers: Array<{ name: string }> }).servers.map((s) => s.name);
    expect(names).toContain("broken");

    const restarted = await app.app.inject({ method: "POST", url: "/api/mcp/broken/restart" });
    expect(restarted.statusCode).toBe(200);
    expect(typeof (restarted.json() as { status: string }).status).toBe("string");

    const removed = await app.app.inject({ method: "DELETE", url: "/api/mcp/broken" });
    expect(removed.statusCode).toBe(200);

    const missing = await app.app.inject({ method: "DELETE", url: "/api/mcp/broken" });
    expect(missing.statusCode).toBe(404);

    const unknownRestart = await app.app.inject({ method: "POST", url: "/api/mcp/broken/restart" });
    expect(unknownRestart.statusCode).toBe(404);
  });

  it("validates the add body", async () => {
    const response = await app.app.inject({ method: "POST", url: "/api/mcp", payload: { name: "x" } });
    expect(response.statusCode).toBe(400);
  });
});

describe("catalog & settings", () => {
  it("GET /api/catalog returns commands, agents, skills and rules", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/catalog" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown[]>;
    expect(Array.isArray(body.slashCommands)).toBe(true);
    expect((body.slashCommands as Array<{ name: string }>).some((c) => c.name === "help")).toBe(true);
    expect(Array.isArray(body.subagents)).toBe(true);
    expect((body.subagents as unknown[]).length).toBeGreaterThan(0);
    expect(Array.isArray(body.skills)).toBe(true);
    expect(Array.isArray(body.permissionRules)).toBe(true);
    expect((body.permissionRules as Array<{ source: string }>).some((r) => r.source === "builtin")).toBe(true);
  });

  it("reads merged settings and writes per-scope documents", async () => {
    const initial = await app.app.inject({ method: "GET", url: "/api/settings" });
    expect(initial.statusCode).toBe(200);
    // Other suites may already have written user-scoped settings (custom
    // providers), so assert the keys this test owns rather than the whole doc.
    const initialSettings = (initial.json() as { settings: Record<string, unknown> }).settings;
    expect(initialSettings.theme).toBeUndefined();
    expect(initialSettings.fontSize).toBeUndefined();

    const writeProject = await app.app.inject({
      method: "PUT",
      url: "/api/settings?scope=project",
      payload: { settings: { theme: "dark", permissions: { allow: ["Bash(git status)"] } } },
    });
    expect(writeProject.statusCode).toBe(200);
    expect((writeProject.json() as { settings: Record<string, unknown> }).settings.theme).toBe("dark");

    const writeUser = await app.app.inject({
      method: "PUT",
      url: "/api/settings?scope=user",
      payload: { settings: { theme: "light", fontSize: 14 } },
    });
    expect(writeUser.statusCode).toBe(200);

    const project = await app.app.inject({ method: "GET", url: "/api/settings?scope=project" });
    expect((project.json() as { settings: Record<string, unknown> }).settings.theme).toBe("dark");

    const merged = await app.app.inject({ method: "GET", url: "/api/settings" });
    const settings = (merged.json() as { settings: Record<string, unknown> }).settings;
    // project wins over user for the same key; user-only keys survive.
    expect(settings.theme).toBe("dark");
    expect(settings.fontSize).toBe(14);

    const file = path.join(app.workspace, ".harness", "settings.json");
    expect(fs.existsSync(file)).toBe(true);

    // A partial update must not erase a sibling key.
    await app.app.inject({
      method: "PUT",
      url: "/api/settings?scope=project",
      payload: { settings: { permissions: { deny: ["Bash(rm -rf /)"] } } },
    });
    const reread = await app.app.inject({ method: "GET", url: "/api/settings?scope=project" });
    const doc = (reread.json() as { settings: Record<string, { allow?: string[]; deny?: string[] }> }).settings;
    expect(doc.permissions?.allow).toEqual(["Bash(git status)"]);
    expect(doc.permissions?.deny).toEqual(["Bash(rm -rf /)"]);
  });

  it("rejects an invalid settings scope", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/settings?scope=nope" });
    expect(response.statusCode).toBe(400);
  });
});

describe("error envelope", () => {
  it("returns the documented envelope for unknown routes", async () => {
    const response = await app.app.inject({ method: "GET", url: "/api/does-not-exist" });
    expect(response.statusCode).toBe(404);
    expect(errorCode(response.body)).toBe("not_found");
  });

  it("maps malformed JSON to a 400 without leaking internals", async () => {
    const response = await app.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: "{not-json",
      headers: { "content-type": "application/json" },
    });
    expect(response.statusCode).toBe(400);
    expect(errorCode(response.body)).toBe("request.invalid");
  });
});
