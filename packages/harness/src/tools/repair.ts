/**
 * Small mistakes models make in a tool call, put right before the call is looked at by hooks, permissions and the tool itself (so all
 * of them see the call that runs): another program's name for a tool ("read_file"), a parameter under another name ("path" for
 * "file_path"), a number or a list sent as text ("20", "[1,2]"), the arguments wrapped once more. A call that is right is not touched,
 * and nothing is guessed: where two readings are possible the call stays as it is and the model is told what was expected.
 */
import { zodToDraft07 } from "@harness-studio/providers";
import type { BuiltinTool } from "./registry.js";

type Schema = Record<string, unknown>;
type Args = Record<string, unknown>;
const isObject = (v: unknown): v is Args => typeof v === "object" && v !== null && !Array.isArray(v);
const squash = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** What other coding agents call the same tool. Only names that mean exactly one of ours. */
const SAME_TOOL: Record<string, readonly string[]> = {
  Read: ["readfile", "openfile", "viewfile", "view", "cat"],
  Write: ["writefile", "createfile", "savefile", "writetofile"],
  Edit: ["editfile", "strreplace", "replaceinfile", "searchreplace"],
  Bash: ["shell", "sh", "terminal", "runcommand", "executecommand", "execcommand", "runterminalcmd", "runterminalcommand", "runshellcommand", "exec"],
  Grep: ["grepsearch", "searchfiles", "searchfilecontent", "searchcontent", "ripgrep", "rg"],
  Glob: ["globsearch", "findfiles", "globfilesearch"],
  WebSearch: ["searchweb", "googlewebsearch", "internetsearch"],
  WebFetch: ["fetchurl", "fetch", "fetchwebpage", "readurl"],
  TodoWrite: ["writetodos", "updatetodos", "todo", "updateplan"],
};

/** The tool a name means, or null when no tool, or more than one, fits. */
export function knownToolName(name: string, names: Iterable<string>): string | null {
  const all = [...names];
  if (all.includes(name)) return name;
  const plain = squash(name.replace(/^functions?\./i, ""));
  if (plain === "") return null;
  const only = (found: string[]): string | null => (found.length === 1 ? found[0]! : null);
  const same = all.filter((n) => squash(n) === plain);
  if (same.length > 0) return only(same);
  const other = all.filter((n) => SAME_TOOL[n]?.includes(plain) === true);
  if (other.length > 0) return only(other);
  // An MCP tool by its own name, without the server's in front.
  return only(all.filter((n) => n.startsWith("mcp__") && squash(n.split("__").slice(2).join("__")) === plain));
}

/** Names that are used for the same parameter. */
const SAME_PARAMETER: readonly string[][] = [
  ["file_path", "path", "file", "filename", "filepath", "target_file", "absolute_path", "notebook_path"],
  ["command", "cmd", "script", "shell_command"],
  ["old_string", "old_str", "old_text", "old", "search"],
  ["new_string", "new_str", "new_text", "new", "replace", "replacement"],
  ["content", "contents", "text", "file_text", "body"],
  ["pattern", "regex", "query", "glob", "glob_pattern"],
  ["query", "q", "search_query", "search_term"],
  ["url", "uri", "link", "href"],
  ["prompt", "instructions", "task"],
];

const FILE_TEXT = new Set(["content", "contents", "file_text"]);

/** The types a value may have, also where the schema gives alternatives; empty: any. */
function typesOf(schema: unknown): string[] {
  if (!isObject(schema)) return [];
  const own = schema.type;
  if (typeof own === "string") return [own];
  if (Array.isArray(own)) return own.filter((t): t is string => typeof t === "string");
  const options = [schema.anyOf, schema.oneOf].find(Array.isArray) as unknown[] | undefined;
  if (options === undefined) return [];
  const each = options.map(typesOf);
  return each.some((t) => t.length === 0) ? [] : [...new Set(each.flat())];
}

const has = (types: string[], value: unknown): boolean => types.some((t) =>
  t === "integer" ? Number.isInteger(value) : t === "array" ? Array.isArray(value) : t === "object" ? isObject(value) : t === "null" ? value === null : typeof value === t);

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The value in the type the schema asks for, when there is one way to read it so; else the value as it is. */
function fitted(value: unknown, schema: unknown, depth: number, name = ""): unknown {
  const types = typesOf(schema);
  let out = value;
  if (types.length > 0 && !has(types, value)) {
    if (typeof value === "string") {
      const text = value.trim();
      const read = /^(true|false)$/i.test(text) ? parsed(text.toLowerCase()) : parsed(text);
      if (read !== undefined && read !== null && has(types, read)) out = read;
      else if (/^(null|none)?$/i.test(text) && types.includes("null")) out = null;
      else if (types.includes("array") && text !== "") out = [value];
    } else if (types.includes("string") && value !== null && value !== undefined) {
      // A file's content given as an object is that object as text; an object is never made a command.
      if (typeof value !== "object") out = String(value);
      else if (FILE_TEXT.has(name)) out = JSON.stringify(value, null, 2);
    } else if (types.includes("array") && value !== null && value !== undefined) out = [value];
  }
  if (depth > 6 || !isObject(schema)) return out;
  if (Array.isArray(out) && isObject(schema.items)) return out.map((v) => fitted(v, schema.items, depth + 1));
  return isObject(out) && isObject(schema.properties) ? fitObject(out, schema, depth + 1) : out;
}

function fitObject(input: Args, schema: Schema, depth: number): Args {
  const props = isObject(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const out: Args = {};
  for (const [key, value] of Object.entries(input)) {
    if (!(key in props)) {
      const free = (p: string) => !(p in input) && !(p in out);
      const same = Object.keys(props).filter((p) => free(p) && squash(p) === squash(key));
      const alike = same.length > 0 ? same : [...required].filter((p) => p in props && free(p) && SAME_PARAMETER.some((g) => g.includes(p) && g.includes(key.toLowerCase())));
      if (alike.length !== 1) out[key] = value;
      else out[alike[0]!] = fitted(value, props[alike[0]!], depth, alike[0]!);
      continue;
    }
    // "not given" written as null.
    if (value === null && !required.has(key) && !has(typesOf(props[key]), null) && typesOf(props[key]).length > 0) continue;
    out[key] = fitted(value, props[key], depth, key);
  }
  return out;
}

/** The arguments as the schema asks for them. */
export function repairArguments(input: unknown, schema: unknown): unknown {
  if (!isObject(schema)) return input;
  const props = isObject(schema.properties) ? schema.properties : {};
  let args = input ?? {};
  if (typeof args === "string") {
    const read = parsed(args);
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    if (isObject(read)) args = read;
    else if (required.length === 1 && typesOf(props[required[0]!]).includes("string")) return { [required[0]!]: args };
    else return input;
  }
  if (!isObject(args)) return input;
  const keys = Object.keys(args);
  if (keys.length === 1 && /^(arguments|args|input|parameters|params)$/.test(keys[0]!) && !(keys[0]! in props)) {
    const inner = args[keys[0]!];
    const read = typeof inner === "string" ? parsed(inner) : inner;
    if (isObject(read)) args = read;
  }
  return fitObject(args as Args, schema, 0);
}

const shapes = new WeakMap<BuiltinTool, unknown>();
/** The schema a tool's arguments are described by. */
export function schemaOf(tool: BuiltinTool): unknown {
  if (tool.inputSchema !== undefined) return tool.inputSchema;
  let shape = shapes.get(tool);
  if (shape === undefined) {
    try {
      shape = zodToDraft07(tool.parameters);
    } catch {
      shape = null;
    }
    shapes.set(tool, shape);
  }
  return shape;
}

/** The input to run a tool with: as it came when the tool takes it, else put right when that makes the tool take it. */
export function repairInput(tool: BuiltinTool, input: unknown): unknown {
  // An MCP tool's own check takes any object, so its schema is what decides.
  if (tool.inputSchema !== undefined) return repairArguments(input, tool.inputSchema);
  if (tool.parse(input).ok) return input;
  const better = repairArguments(input, schemaOf(tool));
  return tool.parse(better).ok ? better : input;
}

/** What a tool takes, in one line, for a model whose call was refused: "file_path: string (required), limit: integer". */
export function expectedInput(tool: BuiltinTool): string {
  const schema = schemaOf(tool);
  if (!isObject(schema) || !isObject(schema.properties)) return "";
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  return Object.entries(schema.properties).slice(0, 14).map(([name, s]) => name + ": " + (typesOf(s).join(" or ") || "any") + (required.has(name) ? " (required)" : "")).join(", ");
}
