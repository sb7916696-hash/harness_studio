#!/usr/bin/env node
/**
 * CLI entry point (`npm start --workspace @harness-studio/server`).
 *
 * Usage:
 *   harness-server [workspace] [--host=127.0.0.1] [--port=4747]
 *                  [--ui-dir=packages/web/dist] [--open]
 *                  [--auth-token-file=...] [--db=...] [--vault-passphrase-file=...]
 *                  [--data-dir=...] [--allow-origin=https://...]...
 *
 * Secrets never belong on a command line (any process can read it): the API
 * token comes from `--auth-token-file`, HARNESS_AUTH_TOKEN or is generated; the
 * vault passphrase from `--vault-passphrase-file` or HARNESS_VAULT_PASSPHRASE.
 * `--auth-token` / `--vault-passphrase` still work for one more release, with a
 * warning. The API always requires the token (spec 15 Â§S7, security plan F5);
 * the UI receives it as an HttpOnly cookie and local tools read
 * `<data dir>/api-token`.
 */
import { appHistoryDir } from "./routes/app-history.js";
import process from "node:process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BIND_HOST, DEFAULT_PORT, VERSION } from "@harness-studio/shared";
import { closeVlmWorker, copyInstallSkills, ensureGlobalHome, searchWeb } from "@harness-studio/harness";
import { buildApp } from "./app.js";
import { connectMcpApp, MCP_APPS, mcpAppConnected } from "./agents.js";
import { bridgeEntry, connectScanned, prepareAgents } from "./routes/router.js";
import { warmKeeperFor, type WarmKeeper } from "./routes/warm-agents.js";
import { automaticConnections } from "./context.js";
import { autopilotFor } from "./autopilot/index.js";
import { closeWarmAcp } from "./acp.js";
import { closeAllBrains } from "./router/acp-brain.js";
import { closeHttpServers } from "./router/connector-streams.js";
import { initialWorkspace, rememberWorkspace } from "./workspace-state.js";
import { generateApiToken, readTokenFromFile, writeApiTokenFile } from "./middleware/api-token.js";
import { globalRedactor } from "./vault/redactor.js";
import { installQuietProcesses } from "./quiet-processes.js";

export interface CliOptions {
  workspace: string;
  host: string;
  port: number;
  authToken?: string;
  dbPath?: string;
  dataDir?: string;
  vaultPassphrase?: string;
  allowedOrigins: string[];
  uiDir?: string;
  open: boolean;
  /** Secret flags given on the command line (deprecated): named in a warning at start. */
  deprecatedSecretFlags: string[];
}

/** Options that take a value; used to tell a workspace argument from an option's value. */
const VALUE_OPTIONS = /^--(?:host|port|ui-dir|auth-token|auth-token-file|db|data-dir|vault-passphrase|vault-passphrase-file|allow-origin)$/;

/** Exported for tests: parses the command line (reads token/passphrase files, never prints them). */
export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    workspace: process.cwd(),
    host: BIND_HOST,
    port: DEFAULT_PORT,
    allowedOrigins: [],
    open: false,
    deprecatedSecretFlags: [],
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (key === "help") {
      printHelp();
      process.exit(0);
    }
    if (key === "open" || key === "no-open") {
      options.open = key === "open" && arg.slice(key.length + 2) !== "=false";
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (eq < 0 && value !== undefined && !value.startsWith("--")) i += 1;

    switch (key) {
      case "host":
        if (value !== undefined) options.host = value;
        break;
      case "port": {
        const port = Number.parseInt(value ?? "", 10);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new Error(`Invalid --port: ${value ?? "(missing)"}`);
        }
        options.port = port;
        break;
      }
      case "ui-dir":
        if (value !== undefined) options.uiDir = path.resolve(value);
        break;
      case "auth-token":
        if (value !== undefined) {
          options.authToken = value;
          options.deprecatedSecretFlags.push("--auth-token");
        }
        break;
      case "auth-token-file":
        if (value !== undefined) options.authToken = readTokenFromFile(path.resolve(value));
        break;
      case "db":
        if (value !== undefined) options.dbPath = path.resolve(value);
        break;
      case "data-dir":
        if (value !== undefined) options.dataDir = path.resolve(value);
        break;
      case "vault-passphrase":
        if (value !== undefined) {
          options.vaultPassphrase = value;
          options.deprecatedSecretFlags.push("--vault-passphrase");
        }
        break;
      case "vault-passphrase-file":
        if (value !== undefined) options.vaultPassphrase = readTokenFromFile(path.resolve(value));
        break;
      case "allow-origin":
        if (value !== undefined) options.allowedOrigins.push(value);
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }

  const workspace = positional[0];
  if (workspace !== undefined) options.workspace = path.resolve(workspace);
  return options;
}

/** Exported for tests. The secret-on-the-command-line flags are deliberately not listed. */
export function helpText(): string {
  return helpBody();
}

function printHelp(): void {
  console.log(helpBody());
}

function helpBody(): string {
  return `Harness-Studio server ${VERSION}

Usage: harness-server [workspace] [options]

Options:
  --host=<addr>                   Bind address (default ${BIND_HOST})
  --port=<n>                      Port (default ${DEFAULT_PORT})
  --ui-dir=<dir>                  Serve the built UI (SPA) from this directory
  --open                          Open the UI in the default browser
  --no-open                       Do not open a browser (also HARNESS_NO_OPEN=1)
  --auth-token-file=<file>        File holding the API token (default: a random one per start,
                                  also HARNESS_AUTH_TOKEN); written to <data dir>/api-token
  --db=<file>                     SQLite database path
  --data-dir=<dir>                App data directory (vault, database)
  --vault-passphrase-file=<file>  File holding the encrypted-file vault passphrase
                                  (also HARNESS_VAULT_PASSPHRASE)
  --allow-origin=<origin>         Extra allowed CORS origin (repeatable)
  --help                          Show this message`;
}

/** Launches the default browser; failures are warnings, never fatal. */
function openBrowser(url: string): void {
  if (process.env.HARNESS_NO_OPEN === "1") return;
  // Only the harness's own page is ever opened: a launch must not send the user to a provider or docs URL.
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url)) return;
  try {
    // On Windows the URL goes straight to the default browser: `cmd /c start` flashed a console window.
    const [command, args] =
      process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", (error: Error) => {
      console.warn(`could not open a browser: ${error.message}`);
    });
    child.unref();
  } catch (error) {
    console.warn(`could not open a browser: ${(error as Error).message}`);
  }
}

async function main(): Promise<void> {
  // Before anything is started: no flashing console windows, and no agent may open the browser.
  installQuietProcesses();
  const options = parseArgs(process.argv.slice(2));
  // PORT is how this server was told where to listen (some launchers set it): the programs the agent starts must not inherit it,
  // or the user's own app would try to listen on the harness's port.
  if (process.env.PORT === String(options.port)) delete process.env.PORT;
  // Named on the command line, it stands. Otherwise reopen where the user was working.
  if (!process.argv.slice(2).some((arg, i, all) => !arg.startsWith("--") && !VALUE_OPTIONS.test(all[i - 1] ?? ""))) {
    options.workspace = initialWorkspace(process.cwd(), os.homedir());
  }
  if (options.deprecatedSecretFlags.length > 0) {
    // A command line is readable by every process on the machine (security plan F6).
    console.warn(
      `WARNING: ${options.deprecatedSecretFlags.join(", ")} puts a secret on the command line where other processes can read it. ` +
        "Use --auth-token-file / HARNESS_AUTH_TOKEN and --vault-passphrase-file / HARNESS_VAULT_PASSPHRASE instead; the flags will be removed.",
    );
  }
  // Whatever the process list shows, it must not show the secret flags' values.
  process.title = "Harness-Studio server";
  if (options.vaultPassphrase !== undefined) {
    process.env.HARNESS_VAULT_PASSPHRASE = options.vaultPassphrase;
  }
  // The API always needs a credential, also on loopback. Explicit file/flag first, then the
  // environment, else a fresh random token for this run.
  const apiToken = options.authToken ?? (process.env.HARNESS_AUTH_TOKEN !== undefined && process.env.HARNESS_AUTH_TOKEN !== "" ? process.env.HARNESS_AUTH_TOKEN : generateApiToken());
  // Not inherited by the agents and tools this server starts.
  delete process.env.HARNESS_AUTH_TOKEN;
  globalRedactor.addSecret(apiToken);
  if (options.dataDir !== undefined) {
    process.env.HARNESS_DATA_DIR = options.dataDir;
  }

  // From this file's own location, never the current folder: a project can't pose as the install.
  const installRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const globalHome = ensureGlobalHome({ installRoot });
  if (globalHome.copiedData) console.log("Copied your sessions and key index to " + globalHome.paths.data);
  if (globalHome.copiedSettings.length > 0) {
    console.log("Now available in every folder: " + globalHome.copiedSettings.join(", "));
  }
  void copyInstallSkills({ installRoot }).catch((error: unknown) => {
    console.warn("Could not copy skills to the global folder: " + (error as Error).message);
  });

  const { app, ctx } = buildApp({
    workspaceRoot: options.workspace,
    host: options.host,
    port: options.port,
    version: VERSION,
    allowedOrigins: options.allowedOrigins,
    authToken: apiToken,
    ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(options.uiDir !== undefined ? { uiDir: options.uiDir } : {}),
    logger: false,
  });

  if (!ctx.workspace.path) throw new Error("No workspace resolved");
  rememberWorkspace(ctx.userHome, ctx.workspace.path);
  ctx.browser.setWebSearch(async (query, signal) => {
    const found = await searchWeb(query, 20, signal);
    return found.ok ? found.results : null;
  });
  await app.listen({ host: options.host, port: options.port });
  // For local tools (scripts/stack.mjs, the MCP bridge). Never printed. Only once the port is ours: a second start that fails on
  // the port must not replace the running server's token.
  writeApiTokenFile(ctx.dataDir, apiToken);
  const browserHost = options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;
  const url = `http://${browserHost.includes(":") ? `[${browserHost}]` : browserHost}:${options.port}`;
  console.log(
    `Harness-Studio server ${VERSION} listening on ${url} (workspace: ${ctx.workspace.path})`,
  );
  if (options.uiDir !== undefined) {
    console.log(`UI: ${url}/  (serving ${options.uiDir})`);
  }
  if (!ctx.trust.isAllowed(ctx.workspace.path)) {
    console.log("This folder's hooks, MCP servers and providers stay off until you trust it in the app.");
  }
  // In the background: a slow server must not hold up the UI.
  void ctx.mcp.connectAll().catch((error: unknown) => {
    console.warn(`MCP connect failed: ${(error as Error).message}`);
  });
  appHistoryDir({ userHome: ctx.userHome });
  ctx.scheduler.start();
  let warm: WarmKeeper | null = null;
  let looking = false;
  /** Connects what was found with the switches as they are now; set once the first look has begun. */
  let connectAgain: (() => void) | null = null;
  // New coding agents join the Universal Router without the user having to scan. On a first start this waits for the user's answer.
  const lookForAgents = (): void => {
    if (looking) return;
    looking = true;
    // Lazy start: the UI is already up. The agents are found and their models listed in the background; the first prompt
    // waits for that only when nothing saved from before could answer it. One live session is kept ready: for the agent
    // used last (or the router's first choice), plus the next one when that agent is near a limit.
    let step = "starting";
    const prepared = prepareAgents(ctx, (s) => {
      step = s;
      console.log("Harness-Studio: " + s + "…");
    });
    const failed = (e: unknown) => console.warn("Preparing agents failed: " + (e as Error).message);
    ctx.router.setPreparation(prepared.usable.catch(failed), () => step);
    warm = warmKeeperFor(ctx, { file: path.join(ctx.userHome, ".harness", "router-last-agent.json"), log: (line) => console.log("Harness-Studio: " + line) });
    // Laptop-friendly default: start ACP sessions on demand instead of keeping idle child processes warm at boot unless HARNESS_WARM_ACP=1.
    if (process.env.HARNESS_WARM_ACP === "1") {
      warm.start([(l) => ctx.router.onChange(l), (l) => ctx.connections.onChange(l)]);
    }
    const agentsRead = prepared.done.catch(failed).then(() => {
      console.log("Harness-Studio: agents read.");
    });
    // The CLI connections start as soon as the agents are read; the autopilot does not wait for them (see below).
    void agentsRead.then(() => {
      // Model lists are read again every 6 hours (they were just read, so not now): each read starts every agent's program.
      setInterval(() => void ctx.modelPool.refresh().catch(() => undefined), 6 * 60 * 60_000).unref();
      // Then Harness-Studio connects every CLI agent itself: from each one's --help it finds a way to use
      // it as a model and tries it once; kept until the agent's version changes. Every 60 minutes
      // agents that were busy, not signed in or new are tried again. With automatic connections off,
      // only agents the user allowed are sent a prompt.
      const connect = () =>
        connectScanned(ctx).then(() => {
          console.log("Harness-Studio: CLI connections: " + ctx.connections.view().map((c) => c.name + " " + c.state).join(", "));
          // Desktop apps the user already has open and allowed are connected as well: nothing is launched and
          // no window is brought forward, so the router can simply use them from the first prompt instead of
          // meeting an app that was granted but never calibrated.
          if (automaticConnections(ctx.routerSettings)) {
            const desktopPass = () =>
              ctx.desktop
                .connectRunning({ onNote: (line) => console.log("Harness-Studio: desktop " + line) })
                .catch((e: unknown) => console.warn("Desktop connect pass failed: " + (e as Error).message));
            void desktopPass();
            // An app the user opens a moment after start-up is picked up here rather than waiting for the
            // hourly pass (only apps with a window are touched, so a closed one is never started).
            setTimeout(() => void desktopPass(), 5 * 60_000).unref();
          }
          return warm?.update();
        });
      setInterval(() => void connect(), 60 * 60_000).unref();
      connectAgain = () => void connect();
      return connect();
    });
    // The autopilot (new apps and models, public benchmark scores, model levels) runs as soon as the agents are read, then on its
    // timer. It does not wait for the CLI connection pass: a single probe can take minutes (an agent answering through its own
    // model), and the startup report has to be saved before that. Its `cli-wiring` step joins the probes that are still running.
    autopilotFor(ctx)?.schedule(agentsRead);
    // Agents that can only work as MCP workers (Freebuff) get Harness-Studio in their MCP settings,
    // merged in with a backup of the file, so they can pull tasks as soon as they are opened.
    for (const m of automaticConnections(ctx.routerSettings) ? MCP_APPS.filter((a) => (ctx.routerSettings.mayUse("cli", a.id) || ctx.routerSettings.mayUse("window", a.id)) && a.present !== undefined && a.present() && !mcpAppConnected(a)) : []) {
      try {
        console.log("Harness-Studio added itself to " + m.name + "'s MCP settings: " + connectMcpApp(m, bridgeEntry(options.port)));
      } catch (e) {
        console.warn("Couldn't add Harness-Studio to " + m.name + ": " + (e as Error).message);
      }
    }
  };
  if (process.env.HARNESS_NO_SCAN !== "1") {
    if (ctx.firstStart.pending) console.log("Harness-Studio: waiting for the first-start page; nothing on this computer is scanned or connected before it is answered.");
    else if (ctx.firstStart.view().choices.findApps) lookForAgents();
    ctx.firstStart.onAnswer((choices) => {
      if (!choices.findApps) return;
      // Already looked: only what may be used has changed.
      if (looking) connectAgain?.();
      else lookForAgents();
    });
  }
  if (options.open) openBrowser(`http://localhost:${options.port}`);

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal} received, shutting down`);
    warm?.stop();
    closeVlmWorker();
    // An open page keeps its event stream; without this the server would wait for the user to close the tab.
    setTimeout(() => app.server.closeAllConnections(), 500).unref();
    const drop = setInterval(() => app.server.closeAllConnections(), 1_000);
    drop.unref();
    void closeWarmAcp()
      .catch(() => undefined)
      .then(() => closeAllBrains())
      .catch(() => undefined)
      .then(() => closeHttpServers())
      .catch(() => undefined)
      .then(() => app.close())
      .then(() => process.exit(0))
      .catch((e: unknown) => {
        console.error(`shutdown failed: ${(e as Error).message}`);
        process.exit(1);
      });
  };
  // A background job (model tests, agent connections, MCP) that fails must never stop Harness-Studio.
  process.on("unhandledRejection", (reason) => console.warn("Harness-Studio: a background task failed: " + (reason instanceof Error ? reason.stack ?? reason.message : String(reason))));
  process.on("uncaughtException", (error) => console.warn("Harness-Studio: an unexpected error was caught: " + (error.stack ?? error.message)));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // Closing the terminal window on Windows.
  process.on("SIGHUP", () => shutdown("SIGHUP"));
  // Started by the launcher: it asks for a clean end over their own channel, and without a launcher there is nobody left to stop this.
  if (process.send !== undefined) {
    process.on("message", (message) => { if (message === "stop") shutdown("stop"); });
    process.on("disconnect", () => shutdown("launcher gone"));
  }
}

/** False when a test imports this file for `parseArgs` (it must not start a server). */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const norm = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
    return norm(fs.realpathSync(entry)) === norm(fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error: unknown) => {
    console.error(`Harness-Studio server failed to start: ${(error as Error).message}`);
    process.exit(1);
  });
}
