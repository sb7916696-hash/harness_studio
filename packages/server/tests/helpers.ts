/**
 * Shared test fixtures for the Phase 6 server suites.
 *
 * Every app gets an in-memory SQLite store, a memory-backed vault, a throwaway
 * workspace on disk, and (optionally) a scripted `MockProvider`. No test talks
 * to the network, the OS keyring, or the real user profile.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ProviderRegistry } from "@harness-studio/providers";
import { MockProvider, type MockStep , testRegistry } from "@harness-studio/test-support";
import { VERSION } from "@harness-studio/shared";
import { buildApp, type BuiltApp } from "../src/app.js";
import type { RouterHooks } from "../src/router/index.js";
import { MemorySecretStore, Vault } from "../src/vault/vault.js";

export interface TestApp extends BuiltApp {
  workspace: string;
  dataDir: string;
  registerProvider(scripts: MockStep[][], delayMs?: number): MockProvider;
}

export interface TestAppOptions {
  scripts?: MockStep[][];
  delayMs?: number;
  authToken?: string;
  host?: string;
  allowedOrigins?: string[];
  workspace?: string;
  dataDir?: string;
  heartbeatMs?: number;
  registry?: ProviderRegistry;
  log?: (level: "warn" | "error", message: string) => void;
  /** Built UI directory served at `/` (Phase 9 static-serving tests). */
  uiDir?: string;
  /** Replaces the router's seams; `agents` defaults to an empty scan so no test reads the machine it runs on. */
  routerHooks?: RouterHooks;
}

export function freshDir(prefix = "harness-server-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A tiny route-free workspace: AGENTS.md plus two source files. */
export function makeWorkspace(root = freshDir()): string {
  const dir = path.join(root, "workspace");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Test workspace\n\nBe terse.\n", "utf-8");
  fs.writeFileSync(path.join(dir, "src", "alpha.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf-8");
  fs.writeFileSync(path.join(dir, "src", "beta.ts"), "export const beta = 2;\n", "utf-8");
  return dir;
}

export function makeTestApp(opts: TestAppOptions = {}): TestApp {
  const root = freshDir();
  const workspace = opts.workspace ?? makeWorkspace(root);
  const dataDir = opts.dataDir ?? path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  // Folder snapshots taken in tests stay in the test's own temp folder, not the user's home.
  process.env.HARNESS_SNAPSHOT_DIR = path.join(root, "snapshots");

  const vault = new Vault({
    dataDir,
    keyring: new MemorySecretStore("os-keyring"),
    fileStore: null,
  });
  const registry = opts.registry ?? testRegistry();

  const { app, ctx } = buildApp({
    workspaceRoot: workspace,
    host: opts.host ?? "127.0.0.1",
    port: 0,
    version: VERSION,
    vault,
    registry,
    dbPath: ":memory:",
    dataDir,
    // Never touch the developer's real ~/.harness: every app gets its own home.
    userHome: path.join(root, "home"),
    heartbeatMs: opts.heartbeatMs ?? 0,
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
    ...(opts.allowedOrigins !== undefined ? { allowedOrigins: opts.allowedOrigins } : {}),
    ...(opts.uiDir !== undefined ? { uiDir: opts.uiDir } : {}),
    ...(opts.log !== undefined ? { log: opts.log } : {}),
    // A unit test must not scan the developer's machine: which CLI agents happen to be installed would decide its
    // ranking (and a `--help` that waits can stall for half a minute). Tests that need agents pass their own list.
    routerHooks: { agents: async () => [], ...opts.routerHooks },
  });

  if (opts.scripts !== undefined) {
    registry.register(new MockProvider({ scripts: opts.scripts, delayMs: opts.delayMs ?? 0 }));
  }

  return {
    app,
    ctx,
    workspace,
    dataDir,
    registerProvider(scripts, delayMs = 0) {
      const provider = new MockProvider({ scripts, delayMs });
      registry.register(provider);
      return provider;
    },
  };
}

/** Creates a mock-backed session through the REST surface. */
export async function createMockSession(
  t: TestApp,
  overrides: { workspacePath?: string; title?: string; mode?: string; modelId?: string } = {},
): Promise<string> {
  const response = await t.app.inject({
    method: "POST",
    url: "/api/sessions",
    payload: {
      workspacePath: overrides.workspacePath ?? t.workspace,
      providerId: "mock",
      modelId: overrides.modelId ?? "mock-scripted",
      ...(overrides.title !== undefined ? { title: overrides.title } : {}),
      ...(overrides.mode !== undefined ? { mode: overrides.mode } : {}),
    },
  });
  if (response.statusCode !== 201) {
    throw new Error(`session create failed: ${response.statusCode} ${response.body}`);
  }
  return (response.json() as { id: string }).id;
}

export function errorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string } };
    return parsed.error?.code;
  } catch {
    return undefined;
  }
}

export async function waitFor<T>(
  probe: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 10_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await probe();
  while (Date.now() < deadline) {
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
    last = await probe();
  }
  if (predicate(last)) return last;
  throw new Error(`Timed out waiting for ${label}`);
}

export interface SseMessage {
  id?: number;
  event?: string;
  data: unknown;
}

/** Minimal SSE client: parses `id:`/`event:`/`data:` frames from a fetch body. */
export class SseClient {
  readonly messages: SseMessage[] = [];
  private closed = false;

  private constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly controller: AbortController,
  ) {}

  static async connect(url: string, headers: Record<string, string> = {}): Promise<SseClient> {
    const controller = new AbortController();
    const response = await fetch(url, {
      headers: { Accept: "text/event-stream", ...headers },
      signal: controller.signal,
    });
    if (response.status !== 200 || response.body === null) {
      controller.abort();
      throw new Error(`SSE connect failed: ${response.status} ${await response.text()}`);
    }
    const client = new SseClient(response.body.getReader(), controller);
    void client.pump();
    return client;
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const split = buffer.indexOf("\n\n");
          if (split < 0) break;
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const message = parseFrame(frame);
          if (message !== null) this.messages.push(message);
        }
      }
    } catch {
      /* aborted */
    }
  }

  find(event: string): SseMessage | undefined {
    return this.messages.find((m) => m.event === event);
  }

  async waitForEvent(event: string, timeoutMs = 10_000): Promise<SseMessage> {
    await waitFor(
      async () => this.messages.filter((m) => m.event === event).length,
      (count) => count > 0,
      timeoutMs,
      `SSE event ${event}`,
    );
    const found = this.find(event);
    if (found === undefined) throw new Error(`missing SSE event ${event}`);
    return found;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
  }
}

function parseFrame(frame: string): SseMessage | null {
  let id: number | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("id:")) {
      const parsed = Number.parseInt(line.slice(3).trim(), 10);
      if (Number.isFinite(parsed)) id = parsed;
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (event === undefined && dataLines.length === 0) return null;
  const raw = dataLines.join("\n");
  let data: unknown = raw;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    /* keep the raw string */
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(event !== undefined ? { event } : {}),
    data,
  };
}

/** Text-only script that completes a turn in one model call. */
export function textScript(text: string, inputTokens = 12, outputTokens = 4): MockStep[][] {
  return [[
    { type: "text", chunks: [text] },
    { type: "usage", inputTokens, outputTokens },
    { type: "finish", reason: "stop" },
  ]];
}
