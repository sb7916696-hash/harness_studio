/**
 * Shared harness for the Phase 8 security gate (master §13 / spec 15).
 *
 * Every suite builds its own throwaway workspace, data directory and SQLite
 * file so no test can touch the developer's real vault, database or user
 * settings. The browser suites serve the BUILT `packages/web/dist` through a
 * tiny static+proxy server: the security gate must hold for the shipped
 * bundle, not just for a dev server.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { VERSION } from "@harness-studio/shared";
import { MemorySecretStore, Vault, buildApp, type BuiltApp } from "@harness-studio/server";
import { createDefaultRegistry, type ProviderRegistry } from "@harness-studio/providers";
import { WorkspaceTrustStore } from "@harness-studio/harness";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");
export const webDist = path.join(repoRoot, "packages", "web", "dist");

export interface SecurityServer {
  app: BuiltApp["app"];
  ctx: BuiltApp["ctx"];
  port: number;
  root: string;
  workspace: string;
  dataDir: string;
  userHome: string;
  logFile: string;
  url(pathname?: string): string;
  close(): Promise<void>;
}

export interface StartServerOptions {
  /** Called with the fresh workspace before the server starts. */
  setupWorkspace?: (workspace: string) => void;
  /** Written to <workspace>/.harness/settings.json when provided. */
  projectSettings?: Record<string, unknown>;
  /** Written to <userHome>/.harness/settings.json when provided. */
  userSettings?: Record<string, unknown>;
  /** Set false to leave the workspace unapproved (default: approved). */
  trustProject?: boolean;
  /** Override the provider registry (e.g. to inject a failing adapter). */
  registry?: ProviderRegistry;
  /** Use the real keyring/encrypted-file vault instead of the memory backend. */
  vault?: (dataDir: string) => Vault;
  host?: string;
  authToken?: string;
  /** Extra origins to allow (defaults cover the dist UI). */
  allowedOrigins?: string[];
}

export function tempRoot(prefix = "harness-sec-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeWorkspace(root: string): string {
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "src", "app.ts"), "export const answer = 42;\n", "utf-8");
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# Security test workspace\n", "utf-8");
  return workspace;
}

function writeSettings(root: string, scope: "workspace" | "home", doc: Record<string, unknown>): void {
  const dir = path.join(root, scope === "workspace" ? "workspace" : "home", ".harness");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(doc, null, 2) + "\n", "utf-8");
}

export async function startSecurityServer(opts: StartServerOptions = {}): Promise<SecurityServer> {
  const root = tempRoot();
  const workspace = makeWorkspace(root);
  const dataDir = path.join(root, "data");
  const userHome = path.join(root, "home");
  const logFile = path.join(root, "logs", "harness.log");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });
  opts.setupWorkspace?.(workspace);
  if (opts.projectSettings !== undefined) writeSettings(root, "workspace", opts.projectSettings);
  if (opts.userSettings !== undefined) writeSettings(root, "home", opts.userSettings);
  // These suites test what a project's settings can do once they apply, so the
  // folder is approved unless a test is specifically about the untrusted case.
  if (opts.trustProject !== false) {
    const trust = new WorkspaceTrustStore(userHome);
    const { fingerprint } = trust.status(workspace);
    if (fingerprint !== null) trust.grant(workspace, fingerprint);
  }

  const registry = opts.registry ?? createDefaultRegistry();
  const vault =
    opts.vault?.(dataDir) ??
    new Vault({ dataDir, keyring: new MemorySecretStore("os-keyring"), fileStore: null });

  const built = buildApp({
    workspaceRoot: workspace,
    host: opts.host ?? "127.0.0.1",
    port: 0,
    version: VERSION,
    vault,
    registry,
    dbPath: path.join(dataDir, "harness.db"),
    dataDir,
    userHome,
    heartbeatMs: 0,
    logFile,
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
    ...(opts.allowedOrigins !== undefined ? { allowedOrigins: opts.allowedOrigins } : {}),
  });

  await built.app.listen({ host: opts.host ?? "127.0.0.1", port: 0 });
  const address = built.app.server.address() as AddressInfo | null;
  const port = address?.port ?? 0;
  if (port === 0) throw new Error("security test server did not bind a port");

  return {
    app: built.app,
    ctx: built.ctx,
    port,
    root,
    workspace,
    dataDir,
    userHome,
    logFile,
    url: (pathname = "/") => "http://127.0.0.1:" + port + pathname,
    close: async () => {
      // Keep-alive sockets (undici fetch pool, EventSource) otherwise make
      // `app.close()` wait forever at the end of a suite.
      built.app.server.closeAllConnections?.();
      await built.app.close();
    },
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/**
 * Serves the production bundle and proxies `/api` (including SSE) to Fastify.
 * Needed because the root hoists Vite 8 while packages/web builds with Vite 6.
 */
export async function startDistUi(
  apiPort: number,
): Promise<{ url: string; port: number; hits: string[]; close(): Promise<void> }> {
  const hits: string[] = [];
  /** Live client + upstream sockets, destroyed on close (SSE never idles). */
  const sockets = new Set<import("node:net").Socket>();
  const upstreams = new Set<http.ClientRequest>();
  const track = (socket: import("node:net").Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const server = http.createServer((req, res) => {
    const raw = req.url ?? "/";
    if (raw === "/api" || raw.startsWith("/api/") || raw.startsWith("/api?")) {
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: "127.0.0.1:" + apiPort };
      delete headers["accept-encoding"];
      const upstream = http.request(
        { host: "127.0.0.1", port: apiPort, path: raw, method: req.method, headers },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      upstreams.add(upstream);
      upstream.on("close", () => upstreams.delete(upstream));
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        res.end("upstream error");
      });
      // A browser that navigates away must not leave the proxy request open.
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
      return;
    }
    const pathname = decodeURIComponent(new URL(raw, "http://local").pathname);
    hits.push(pathname);
    const candidate = path.resolve(webDist, "." + (pathname === "/" ? "/index.html" : pathname));
    const inside = candidate.startsWith(webDist);
    const file =
      inside && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(webDist, "index.html");
    const body = fs.readFileSync(file);
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
    res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.on("connection", track);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: "http://127.0.0.1:" + port,
    port,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        for (const upstream of upstreams) upstream.destroy();
        upstreams.clear();
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export async function launchChromium(): Promise<Browser> {
  return chromium.launch({ headless: true });
}

/** Collects page errors and console errors so a suite can fail loudly on them. */
export function watchPage(page: Page): { errors: string[] } {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push("console: " + msg.text());
  });
  return { errors };
}

export async function getJson(
  server: SecurityServer,
  pathname: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(server.url(pathname), init);
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, text };
}

export async function postJson(
  server: SecurityServer,
  pathname: string,
  payload: unknown,
): Promise<{ status: number; body: unknown; text: string }> {
  return getJson(server, pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}
