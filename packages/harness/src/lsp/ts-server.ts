/**
 * A small language server for TypeScript and JavaScript, run as a process of its own (`node ts-server.js <where typescript is>`).
 *
 * It speaks the part of LSP that Harness-Studio's client uses (diagnostics, hover, definition, references, workspace symbols) over the
 * TypeScript compiler's own LanguageService. So type checking works wherever TypeScript itself is installed, with nothing to add; an
 * installed typescript-language-server still goes first (servers.ts).
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as TS from "typescript";
import { MessageDecoder, encodeMessage } from "./client.js";

type Json = Record<string, unknown>;
const ts = createRequire(import.meta.url)(process.argv[2] ?? "typescript") as typeof TS;

const open = new Map<string, { version: number; text: string }>();
let root = process.cwd();
const slashed = (p: string): string => p.replace(/\\/g, "/");
const key = (p: string): string => { const s = slashed(path.resolve(p)); return process.platform === "win32" ? s[0]!.toLowerCase() + s.slice(1) : s; };
const fileOf = (uri: string): string => key(fileURLToPath(uri));

/** One service per tsconfig, made when a file under it is first asked about; files without one share a permissive service. */
interface Project { service: TS.LanguageService; files: Set<string> }
const projects = new Map<string, Project>();

function projectFor(file: string): Project {
  const found = ts.findConfigFile(path.dirname(file), ts.sys.fileExists, "tsconfig.json") ?? ts.findConfigFile(path.dirname(file), ts.sys.fileExists, "jsconfig.json");
  // Only inside the workspace: a tsconfig of some folder above it is another project's.
  const config = found !== undefined && key(found).startsWith(key(root) + "/") ? key(found) : "";
  let project = projects.get(config);
  if (project === undefined) {
    let options: TS.CompilerOptions = { allowJs: true, checkJs: false, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, skipLibCheck: true, esModuleInterop: true, strict: false };
    const files = new Set<string>();
    if (config !== "") {
      const read = ts.readConfigFile(config, ts.sys.readFile);
      const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, ts.sys, path.dirname(config));
      options = { ...parsed.options, noEmit: true, skipLibCheck: true };
      delete options.incremental; delete options.composite; delete options.tsBuildInfoFile;
      for (const f of parsed.fileNames) files.add(key(f));
    }
    const host: TS.LanguageServiceHost = {
      getScriptFileNames: () => [...files].filter((f) => open.has(f) || fs.existsSync(f)),
      getScriptVersion: (f) => { const o = open.get(key(f)); if (o !== undefined) return "o" + o.version; try { return String(fs.statSync(f).mtimeMs); } catch { return "0"; } },
      getScriptSnapshot: (f) => { const text = open.get(key(f))?.text ?? ts.sys.readFile(f); return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text); },
      getCurrentDirectory: () => (config !== "" ? path.dirname(config) : root),
      getCompilationSettings: () => options,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      fileExists: (f) => open.has(key(f)) || ts.sys.fileExists(f),
      readFile: (f) => open.get(key(f))?.text ?? ts.sys.readFile(f),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    };
    project = { service: ts.createLanguageService(host), files };
    projects.set(config, project);
  }
  project.files.add(file);
  return project;
}

const send = (message: Json): void => void process.stdout.write(encodeMessage({ jsonrpc: "2.0", ...message }));

function sourceOf(project: Project, file: string): TS.SourceFile | undefined {
  return project.service.getProgram()?.getSourceFile(file);
}
function rangeIn(source: TS.SourceFile, start: number, length: number): Json {
  return { start: source.getLineAndCharacterOfPosition(start), end: source.getLineAndCharacterOfPosition(start + length) };
}

function publish(uri: string): void {
  const file = fileOf(uri);
  let diagnostics: Json[] = [];
  try {
    const project = projectFor(file);
    const source = sourceOf(project, file);
    const found = [...project.service.getSyntacticDiagnostics(file), ...project.service.getSemanticDiagnostics(file)];
    diagnostics = found.map((d) => ({
      range: source !== undefined && d.start !== undefined ? rangeIn(source, d.start, d.length ?? 0) : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      severity: d.category === ts.DiagnosticCategory.Error ? 1 : d.category === ts.DiagnosticCategory.Warning ? 2 : 4,
      code: d.code,
      source: "ts",
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    }));
  } catch (e) {
    process.stderr.write("diagnostics failed: " + (e as Error).message + "\n");
  }
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
}

/** Position in a request → the file, its service and the offset. */
function at(params: Json): { file: string; project: Project; offset: number } {
  const file = fileOf((params.textDocument as { uri: string }).uri);
  const project = projectFor(file);
  const source = sourceOf(project, file);
  if (source === undefined) throw new Error("the file is not part of the project");
  const p = params.position as { line: number; character: number };
  const line = Math.min(p.line, source.getLineStarts().length - 1);
  return { file, project, offset: Math.min(source.getPositionOfLineAndCharacter(line, 0) + p.character, source.getEnd()) };
}
const locate = (project: Project, spans: readonly { fileName: string; textSpan: TS.TextSpan }[] | undefined): Json[] =>
  (spans ?? []).flatMap((s) => { const src = sourceOf(project, s.fileName); return src === undefined ? [] : [{ uri: pathToFileURL(s.fileName).href, range: rangeIn(src, s.textSpan.start, s.textSpan.length) }]; });

const KIND: Record<string, number> = { class: 5, method: 6, property: 7, enum: 10, interface: 11, function: 12, var: 13, let: 13, const: 14, "local function": 12, type: 26, alias: 13, module: 2 };

const requests: Record<string, (params: Json) => unknown> = {
  initialize: (p) => {
    if (typeof p.rootUri === "string") root = fileURLToPath(p.rootUri);
    return { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, referencesProvider: true, workspaceSymbolProvider: true }, serverInfo: { name: "harness-typescript", version: ts.version } };
  },
  shutdown: () => null,
  "textDocument/hover": (p) => {
    const { file, project, offset } = at(p);
    const info = project.service.getQuickInfoAtPosition(file, offset);
    if (info === undefined) return null;
    const doc = ts.displayPartsToString(info.documentation);
    return { contents: { kind: "markdown", value: "```ts\n" + ts.displayPartsToString(info.displayParts) + "\n```" + (doc !== "" ? "\n" + doc : "") } };
  },
  "textDocument/definition": (p) => { const { file, project, offset } = at(p); return locate(project, project.service.getDefinitionAtPosition(file, offset)); },
  "textDocument/references": (p) => { const { file, project, offset } = at(p); return locate(project, project.service.getReferencesAtPosition(file, offset)); },
  "workspace/symbol": (p) => {
    // Nothing was opened yet: the workspace's own tsconfig is the project to look in.
    if (projects.size === 0) for (const c of [path.join(root, "index.ts"), ...fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, "tsconfig.json"))).slice(0, 10).map((e) => path.join(root, e.name, "index.ts"))]) projectFor(key(c));
    return [...projects.values()].flatMap((project) => project.service.getNavigateToItems(String(p.query ?? ""), 60, undefined, true).flatMap((i) => locate(project, [i]).map((location) => ({ name: i.name, kind: KIND[i.kind] ?? 13, location, ...(i.containerName !== "" ? { containerName: i.containerName } : {}) })))).slice(0, 100);
  },
};

/** Typing sends many versions: only the last one is checked. */
const due = new Map<string, NodeJS.Timeout>();
const checkSoon = (uri: string): void => { clearTimeout(due.get(uri)); due.set(uri, setTimeout(() => { due.delete(uri); publish(uri); }, 40)); };

const decoder = new MessageDecoder();
process.stdin.on("data", (chunk: Buffer) => {
  for (const message of decoder.push(chunk) as unknown as Array<{ id?: number; method?: string; params?: Json }>) {
    const { id, method = "", params = {} } = message;
    if (method === "textDocument/didOpen") {
      const d = params.textDocument as { uri: string; text: string };
      open.set(fileOf(d.uri), { version: 1, text: d.text });
      checkSoon(d.uri);
    } else if (method === "textDocument/didChange") {
      const d = params.textDocument as { uri: string; version: number };
      const changes = params.contentChanges as Array<{ text: string }>;
      open.set(fileOf(d.uri), { version: d.version, text: changes[changes.length - 1]?.text ?? "" });
      checkSoon(d.uri);
    } else if (method === "textDocument/didSave") {
      checkSoon((params.textDocument as { uri: string }).uri);
    } else if (method === "exit") {
      process.exit(0);
    } else if (id !== undefined) {
      const answer = requests[method];
      try {
        if (answer === undefined) send({ id, error: { code: -32601, message: "not supported: " + method } });
        else send({ id, result: answer(params ?? {}) ?? null });
      } catch (e) {
        send({ id, error: { code: -32603, message: (e as Error).message } });
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
