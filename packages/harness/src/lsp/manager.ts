/**
 * Owns one language-server process per configured server, started lazily the
 * first time a file of that language is touched. `Lsp` is the only caller.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LanguageClient, LspUnavailableError, type Diagnostic } from "./client.js";
import {
  commandAvailable,
  loadLspServers,
  serverForFile,
  type LspServerSpec,
} from "./servers.js";

export interface LspManagerOptions {
  workspaceRoot: string;
  home?: string;
  /** Project `.lsp.json` / `lspServers` apply only in a trusted folder. */
  allowed: boolean;
  pluginServers?: LspServerSpec[];
  log?: (message: string) => void;
  /** Injectable for tests: is this command installed? */
  available?: (command: string) => boolean;
}

export interface LspServerStatus {
  id: string;
  command: string;
  source: LspServerSpec["source"];
  extensions: string[];
  available: boolean;
  running: boolean;
  install?: string;
}

/** "Cannot find module", "could not find a declaration file", "no JSX types": true of every new project before its install. */
const MISSING_IMPORT = new Set([2307, 2792, 2875, 7016, 7026, 2503, 2580, 2591]);

/** The TypeScript to check with: the project's own (only of a trusted folder: loading it runs its code), else the one beside the harness. */
function findTypescript(workspace: string, trusted: boolean | undefined): string | null {
  for (const from of [...(trusted === true ? [path.join(path.resolve(workspace), "package.json")] : []), import.meta.url]) {
    try {
      const file = createRequire(from).resolve("typescript");
      if (fs.existsSync(file)) return file;
    } catch { /* not there */ }
  }
  return null;
}

export class LspManager {
  readonly servers: LspServerSpec[];
  readonly warnings: string[];
  private readonly options: LspManagerOptions;
  private readonly clients = new Map<string, LanguageClient>();
  private readonly starting = new Map<string, Promise<LanguageClient>>();
  private readonly availability = new Map<string, boolean>();
  private shutdownDone = false;

  constructor(options: LspManagerOptions) {
    this.options = options;
    const loaded = loadLspServers({
      workspaceRoot: options.workspaceRoot,
      ...(options.home !== undefined ? { home: options.home } : {}),
      allowed: options.allowed,
      ...(options.pluginServers !== undefined ? { pluginServers: options.pluginServers } : {}),
    });
    this.servers = loaded.servers.map((spec) => this.orBuiltin(spec));
    this.warnings = loaded.warnings;
  }

  /** TypeScript's own checker takes the place of a typescript-language-server that is not installed. */
  private orBuiltin(spec: LspServerSpec): LspServerSpec {
    if (spec.id !== "typescript" || spec.source !== "built-in" || this.options.available !== undefined || this.isAvailable(spec)) return spec;
    const lib = findTypescript(this.workspaceRoot, this.options.allowed);
    if (lib === null) return spec;
    this.availability.set(spec.id, true);
    return { ...spec, command: process.execPath, args: [fileURLToPath(new URL("./ts-server.js", import.meta.url)), lib] };
  }

  /**
   * What is wrong with a file right after it was written, as short lines for the model; null when nothing is, or no server can say in time.
   * Imports that cannot be found are left out: in a project being built the other file or the package often comes a step later.
   */
  async problemsAfterEdit(file: string, timeoutMs = 6_000): Promise<string | null> {
    const spec = this.serverFor(file);
    if (spec === undefined || !this.isAvailable(spec)) return null;
    let found: Diagnostic[] | null;
    try {
      found = (await Promise.race([this.diagnostics(file, timeoutMs), new Promise<null>((r) => { setTimeout(() => r(null), timeoutMs).unref?.(); })]))?.diagnostics ?? null;
    } catch { return null; }
    const errors = (found ?? []).filter((d) => d.severity === 1 && !MISSING_IMPORT.has(Number(d.code)));
    if (errors.length === 0) return null;
    const lines = errors.slice(0, 8).map((d) => "- line " + (d.range.start.line + 1) + ": " + d.message.split("\n")[0]!.slice(0, 220) + (d.code !== undefined ? " (" + String(d.code) + ")" : ""));
    return path.basename(file) + " has " + errors.length + " error" + (errors.length === 1 ? "" : "s") + " now (" + spec.id + "):\n" + lines.join("\n") + (errors.length > lines.length ? "\n- and " + (errors.length - lines.length) + " more" : "") + "\nFix them if your change caused them.";
  }

  get workspaceRoot(): string {
    return path.resolve(this.options.workspaceRoot);
  }

  serverFor(file: string): LspServerSpec | undefined {
    return serverForFile(this.servers, file);
  }

  status(): LspServerStatus[] {
    return this.servers.map((spec) => ({
      id: spec.id,
      command: spec.command,
      source: spec.source,
      extensions: Object.keys(spec.extensionToLanguage).sort(),
      available: this.isAvailable(spec),
      running: this.clients.get(spec.id)?.running === true,
      ...(spec.install !== undefined ? { install: spec.install } : {}),
    }));
  }

  private isAvailable(spec: LspServerSpec): boolean {
    const cached = this.availability.get(spec.id);
    if (cached !== undefined) return cached;
    const check = this.options.available ?? commandAvailable;
    let ok: boolean;
    try {
      ok = check(spec.command);
    } catch {
      ok = false;
    }
    this.availability.set(spec.id, ok);
    return ok;
  }

  /** The server for this file, started on first use. Throws a readable error. */
  async clientFor(file: string): Promise<{ client: LanguageClient; spec: LspServerSpec; absPath: string }> {
    const absPath = path.isAbsolute(file) ? file : path.resolve(this.workspaceRoot, file);
    const spec = this.serverFor(absPath);
    if (spec === undefined) {
      const extension = path.extname(absPath).toLowerCase() || "(none)";
      const covered = [...new Set(this.servers.flatMap((s) => Object.keys(s.extensionToLanguage)))].sort().join(" ");
      throw new LspUnavailableError(
        "No language server is configured for " + extension + " files." +
        (covered !== "" ? " Configured extensions: " + covered + "." : ""),
      );
    }
    if (!this.isAvailable(spec)) {
      throw new LspUnavailableError(
        spec.command + " is not installed or not on PATH, so " + spec.id + " cannot run." +
        (spec.install !== undefined ? " Install it with: " + spec.install : ""),
      );
    }
    const client = await this.ensureClient(spec);
    return { client, spec, absPath };
  }

  private async ensureClient(spec: LspServerSpec): Promise<LanguageClient> {
    const running = this.clients.get(spec.id);
    if (running?.running === true) return running;
    const pending = this.starting.get(spec.id);
    if (pending !== undefined) return pending;
    const client = new LanguageClient({
      command: spec.command,
      args: spec.args,
      cwd: this.workspaceRoot,
      ...(spec.env !== undefined ? { env: spec.env } : {}),
      ...(this.options.log !== undefined
        ? { onStderr: (line: string) => this.options.log?.("[" + spec.id + "] " + line) }
        : {}),
    });
    const started = (async () => {
      try {
        await client.start();
        this.clients.set(spec.id, client);
        return client;
      } catch (error) {
        throw error instanceof LspUnavailableError
          ? error
          : new LspUnavailableError(spec.command + " failed to start: " + (error as Error).message);
      } finally {
        this.starting.delete(spec.id);
      }
    })();
    this.starting.set(spec.id, started);
    return started;
  }

  async diagnostics(file: string, timeoutMs = 15_000): Promise<{ spec: LspServerSpec; absPath: string; diagnostics: Diagnostic[] | null }> {
    const { client, spec, absPath } = await this.clientFor(file);
    const { uri } = client.openDocument(absPath);
    const diagnostics = await client.waitForDiagnostics(uri, timeoutMs);
    return { spec, absPath, diagnostics };
  }

  private fileUri(absPath: string): string {
    return pathToFileURL(absPath).href;
  }

  async hover(file: string, line: number, character: number): Promise<{ spec: LspServerSpec; result: unknown }> {
    const { client, spec, absPath } = await this.clientFor(file);
    client.openDocument(absPath);
    const result = await client.request("textDocument/hover", {
      textDocument: { uri: this.fileUri(absPath) },
      position: position(line, character),
    });
    return { spec, result };
  }

  async definition(file: string, line: number, character: number): Promise<{ spec: LspServerSpec; result: unknown }> {
    const { client, spec, absPath } = await this.clientFor(file);
    client.openDocument(absPath);
    const result = await client.request("textDocument/definition", {
      textDocument: { uri: this.fileUri(absPath) },
      position: position(line, character),
    });
    return { spec, result };
  }

  async references(file: string, line: number, character: number): Promise<{ spec: LspServerSpec; result: unknown }> {
    const { client, spec, absPath } = await this.clientFor(file);
    client.openDocument(absPath);
    const result = await client.request("textDocument/references", {
      textDocument: { uri: this.fileUri(absPath) },
      position: position(line, character),
      context: { includeDeclaration: true },
    });
    return { spec, result };
  }

  async symbols(query: string): Promise<{ specs: LspServerSpec[]; results: Array<{ spec: LspServerSpec; result: unknown }> }> {
    const usable = this.servers.filter((spec) => this.isAvailable(spec));
    if (usable.length === 0) {
      throw new LspUnavailableError("No language server is installed, so workspace symbols are unavailable.");
    }
    const results: Array<{ spec: LspServerSpec; result: unknown }> = [];
    for (const spec of usable) {
      try {
        const client = await this.ensureClient(spec);
        results.push({ spec, result: await client.request("workspace/symbol", { query }, 20_000) });
      } catch (error) {
        results.push({ spec, result: { error: (error as Error).message } });
      }
    }
    return { specs: usable, results };
  }

  async shutdown(): Promise<void> {
    if (this.shutdownDone) return;
    this.shutdownDone = true;
    const pending = [...this.starting.values()];
    this.starting.clear();
    await Promise.allSettled(pending);
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client.shutdown()));
  }
}

/** The tool takes 1-based line and character; LSP counts both from zero. */
function position(line: number, character: number): { line: number; character: number } {
  return { line: Math.max(0, Math.floor(line) - 1), character: Math.max(0, Math.floor(character) - 1) };
}
