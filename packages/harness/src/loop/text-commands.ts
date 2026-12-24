/**
 * Some models write a command into their reply instead of calling the tool. A reply that ENDS in complete commands for tools that
 * exist is run as those tool calls, so the work carries on; a command that cannot be read is reported, so the model can be told.
 * A command quoted inside an explanation (text after it, or a code block) is left alone.
 */
import { knownToolName } from "../tools/repair.js";

export interface TextCommand {
  name: string;
  input: Record<string, unknown>;
}

export interface TextCommands {
  calls: TextCommand[];
  /** The reply without the commands that were read. */
  rest: string;
  /** The reply ends in a command that could not be read: nothing can run. */
  unreadable: boolean;
}

/** Where a command starts: on its own line, or after the end of a sentence. */
const START = /(?:^|\n|[.:!?]\s)[ \t]*(<tool_call>|<function=|<(?:function_call|tool_use)>|<(?:\w+:)?(?:function_calls|tool_calls|invoke)\b|\[TOOL_CALLS\]|<\|(?:python_tag|tool_call|tool_calls_section_begin|tool_call_begin|tool_calls_begin)\|>)/;
const CLOSERS = /^(?:\s*(?:<\/[^<>]{0,60}>|<\|[\w ]{1,40}\|>|,(?=\s*\{)|\](?=\s*(?:$|<))))*\s*/;
/** What may stand in front of a command: the wrappers the different model families put around their calls. */
const OPENERS = /^(?:\s*(?:<(?:\w+:)?(?:tool_call|function_call|function_calls|tool_use|tool_calls)>|\[TOOL_CALLS\]|<\|(?:python_tag|tool_call|tool_calls_section_begin|tool_calls_begin|tool_call_begin)\|>|\[(?=\s*\{)))*\s*/;
const FUNCTION = /^(?:<tool_call>\s*)?<function=([\w.-]+)>((?:\s*<parameter=[\w.-]+>[\s\S]*?<\/parameter>)*)\s*<\/function>/;
const PARAMETER = /<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g;
/** Parameters that are text whatever they look like. */
const TEXT_KEYS = new Set(["command", "content", "old_string", "new_string", "file_path", "path", "pattern", "description", "query", "prompt", "url"]);

/**
 * A command's JSON. Models often put real line breaks or tabs inside a string (a file's content), which JSON forbids: those are
 * escaped and read again. Throws when it still is not JSON.
 */
export function parseCommandJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    let out = "";
    let quoted = false;
    for (let i = 0; i < body.length; i++) {
      const c = body[i]!;
      if (quoted && c === "\\") {
        out += c + (body[++i] ?? "");
        continue;
      }
      if (c === '"') quoted = !quoted;
      out += quoted && c < " " ? JSON.stringify(c).slice(1, -1) : c;
    }
    return JSON.parse(out) as unknown;
  }
}

/** A command that starts on its own line and is still in the text: it was not read, so it did not run. */
export const holdsUnreadCommand = (reply: string): boolean => /(?:^|\n)[ \t]*<tool_call>\s*\{/.test(reply.replace(/```[\s\S]*?```/g, ""));

/** The index after the brace that closes the object starting at `from`, or -1. */
function objectEnd(text: string, from: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function value(key: string, raw: string): unknown {
  const text = raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  if (TEXT_KEYS.has(key) || !/^\s*(?:true|false|-?\d+(?:\.\d+)?|\[[\s\S]*\]|\{[\s\S]*\})\s*$/.test(text)) return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

const INVOKE = /^<(?:\w+:)?invoke\s+name=["']([\w.-]+)["']\s*>((?:\s*<(?:\w+:)?parameter\s+name=["'][\w.-]+["'][^>]*>[\s\S]*?<\/(?:\w+:)?parameter>)*)\s*<\/(?:\w+:)?invoke>/;
const INVOKE_PARAMETER = /<(?:\w+:)?parameter\s+name=["']([\w.-]+)["'][^>]*>([\s\S]*?)<\/(?:\w+:)?parameter>/g;
/** `Write <arg_key>file_path</arg_key> <arg_value>a.js</arg_value> …` */
const KEYED = /^([\w.-]+)\s*((?:<arg_key>[\s\S]*?<\/arg_key>\s*<arg_value>[\s\S]*?<\/arg_value>\s*)+)/;
const KEYED_PARAMETER = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g;
/** `functions.Write:0<|tool_call_argument_begin|>{…}` */
const NUMBERED = /^(?:functions\.)?([\w.-]+?)(?::\d+)?\s*<\|tool_call_argument_begin\|>\s*(?=\{)/;

/** Name and arguments under the names the different services use for them. */
function callFrom(parsed: unknown): TextCommand | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const outer = parsed as Record<string, unknown>;
  const p = (typeof outer.function === "object" && outer.function !== null ? outer.function : outer) as Record<string, unknown>;
  const name = p.name ?? p.tool_name ?? p.tool ?? (typeof p.function === "string" ? p.function : undefined);
  const given = p.arguments ?? p.input ?? p.parameters ?? p.args ?? p.tool_input ?? {};
  const input = typeof given === "string" ? parseCommandJson(given) : given;
  if (typeof name !== "string" || typeof input !== "object" || input === null || Array.isArray(input)) return null;
  return { name, input: input as Record<string, unknown> };
}

/** One command at the start of `text`, and how much of it that was; null when there is none that can be read. */
function readOne(text: string): { call: TextCommand; length: number } | null {
  const named = FUNCTION.exec(text);
  if (named !== null) {
    const input = Object.fromEntries([...named[2]!.matchAll(PARAMETER)].map((m) => [m[1]!, value(m[1]!, m[2]!)]));
    return { call: { name: named[1]!, input }, length: named[0].length };
  }
  const inner = text.slice(OPENERS.exec(text)?.[0].length ?? 0);
  const skipped = text.length - inner.length;
  for (const [shape, parameter] of [[INVOKE, INVOKE_PARAMETER], [KEYED, KEYED_PARAMETER], [FUNCTION, PARAMETER]] as const) {
    const m = shape.exec(inner);
    if (m === null) continue;
    const input = Object.fromEntries([...m[2]!.matchAll(parameter)].map((p) => [p[1]!.trim(), value(p[1]!.trim(), p[2]!)]));
    return { call: { name: m[1]!, input }, length: skipped + m[0].length };
  }
  const numbered = NUMBERED.exec(inner);
  const from = numbered?.[0].length ?? 0;
  if (inner[from] !== "{") return null;
  const end = objectEnd(inner, from);
  if (end < 0) return null;
  try {
    const parsed = parseCommandJson(inner.slice(from, end));
    const call = numbered !== null ? { name: numbered[1]!, input: parsed as Record<string, unknown> } : callFrom(parsed);
    return call === null ? null : { call, length: skipped + end };
  } catch {
    return null;
  }
}

/** A code block at the end of the reply that holds nothing but calls of tools that exist ("```json {"name": "Write", …}```"). */
function commandsInBlocks(reply: string, toolNames: ReadonlySet<string>): TextCommands | null {
  const calls: TextCommand[] = [];
  let left = reply.trimEnd();
  for (;;) {
    const block = /(?:^|\n)[ \t]*```[\w-]*[ \t]*\n((?:(?!```)[\s\S])*?)\n?[ \t]*```\s*$/.exec(left);
    if (block === null) break;
    const found: TextCommand[] = [];
    let body = block[1]!.trim();
    while (body !== "") {
      const one = readOne(body);
      const name = one === null ? null : knownToolName(one.call.name, toolNames);
      if (one === null || name === null || Object.keys(one.call.input).length === 0) break;
      found.push({ ...one.call, name });
      body = body.slice(one.length).replace(CLOSERS, "");
    }
    if (found.length === 0 || body !== "") break;
    calls.unshift(...found);
    left = left.slice(0, block.index).trimEnd();
  }
  return calls.length === 0 ? null : { calls, rest: left.trim(), unreadable: false };
}

/** `working`: the user asked for work, so calls in a code block at the end are meant, not shown as an example. */
export function commandsInText(reply: string, toolNames: ReadonlySet<string>, working = false): TextCommands {
  const none: TextCommands = { calls: [], rest: reply, unreadable: false };
  const inBlocks = working ? commandsInBlocks(reply, toolNames) : null;
  if (inBlocks !== null) return inBlocks;
  const found = START.exec(reply);
  if (found === null) return none;
  const at = found.index + found[0].length - found[1]!.length;
  const before = reply.slice(0, at);
  // Inside an open code block it is an example.
  if ((before.match(/```/g)?.length ?? 0) % 2 === 1) return none;
  const calls: TextCommand[] = [];
  let left = reply.slice(at);
  while (left !== "") {
    const one = readOne(left);
    const name = one === null ? null : knownToolName(one.call.name, toolNames);
    if (one === null || name === null) break;
    calls.push({ ...one.call, name });
    left = left.slice(one.length).replace(CLOSERS, "");
  }
  if (calls.length > 0 && left === "") return { calls, rest: before.trim(), unreadable: false };
  // It ends in command markup that could not all be read: nothing of it runs.
  return /<\/(?:\w+:)?(?:tool_call|function|parameter|function_call|function_calls|invoke|tool_use)>\s*$|^<(?:tool_call|function=)[^\n]*$/.test(reply.slice(at).trim()) ? { ...none, unreadable: true } : none;
}

const MAKES = /\b(?:build|create|write|make|implement|generate|scaffold|set up|develop|add|code)\b/i;
/** Asked about, not asked for. */
const ASKS_ABOUT = /^\s*(?:how|what|why|when|where|which|who|explain|describe|does|do|is|are|should|tell me)\b/i;
const FILE_NAME = /(?<![\w./:@\\-])(?:[\w.-]+\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|py|java|kt|go|rs|rb|php|cs|c|h|cpp|hpp|swift|dart|lua|sh|ps1|sql|html?|s?css|vue|svelte|json|ya?ml|toml|md|txt|csv|xml|env|ini)(?![\w/-]|\.\w)/gi;
/** True when the user wants something made or changed, not explained. */
export const asksForWork = (request: string): boolean =>
  !ASKS_ABOUT.test(request) && /\b(?:build|create|write|make|implement|generate|scaffold|set ?up|develop|add|code|fix|change|update|edit|modify|remove|delete|rename|move|install|run|start|refactor|convert|improve|finish|continue|deploy|test)\b/i.test(request);
/** Asked about, not asked for: nothing has to happen on the computer. */
export const isQuestion = (request: string): boolean => ASKS_ABOUT.test(request) || /\?\s*$/.test(request);

/** Libraries that are named like a file. */
const NOT_A_FILE = /^(?:node|next|nuxt|vue|react|three|express|d3|p5|chart|discord|ember|backbone|alpine|angular|babylon|moment|require|socket\.io)\.js$/i;

/** The files a request asks to be made ("Build …: src/store.js, public/index.html"), as they are written there. A question names none. */
export function filesAskedFor(request: string): string[] {
  if (!MAKES.test(request) || ASKS_ABOUT.test(request)) return [];
  return [...new Set((request.match(FILE_NAME) ?? []).filter((f) => !NOT_A_FILE.test(f) && !f.includes("..")))].slice(0, 60);
}

/** A reply whose last sentence announces a next action instead of doing it. */
const ANNOUNCES = /\b(?:let me(?! know)|i['’]?ll(?! be)|i will(?! be)|i am going to|i['’]m going to|now (?:i['’]?ll|let me|check|run|create|wait|start)|next,? i)\b[^.!?\n]{0,200}[.:…]?\s*$/i;
/** Words with which a model says it cannot go on without the user. */
const WAITS = /\b(?:cannot|can['’]t|could not|couldn['’]t|unable|blocked|need(?:s)? (?:you|your)|waiting for|please (?:provide|confirm|tell|give|share|run)|password)\b/i;

/** It asks the user something or says what it lacks. "Waiting for…" alone does not count: that can be a status line. */
export const asksUser = (reply: string): boolean => {
  // Only what it says at the end: words in the code of a long answer are not said to the user, and "could not run the tests" lacks nothing.
  const end = reply.replace(/```[\s\S]*?```/g, "").trim().slice(-600);
  return /\?$/.test(end) || /\b(?:(?:cannot|can['’]t|could not|couldn['’]t|unable to)(?! (?:run|test|verify|execute|check)\b)|unable(?! to\b)|blocked|need(?:s)? (?:you|your)|please (?:provide|confirm|tell|give|share))\b/i.test(end);
};

export const announcesAction = (reply: string): boolean => ANNOUNCES.test(reply.trim());
export const waitsForUser = (reply: string): boolean => /\?\s*$/.test(reply.trim()) || WAITS.test(reply);

/** Code that leaves parts out is not a file. */
const PARTIAL = /(?:\/\/|#|<!--|\/\*|--)\s*(?:\.{3}|…)|\b(?:rest of|existing|remaining|previous|same as|your) (?:the |your )?(?:code|file|content|styles|logic|implementation)\b|^\s*(?:\.{3}|…)\s*$/im;
const SHELL = /^(?:bash|sh|shell|zsh|console|terminal|powershell|ps1|cmd|bat|diff|patch|text|txt|output|log)$/i;

function fileNamed(text: string): string | null {
  const names = [...new Set(text.match(FILE_NAME) ?? [])].filter((f) => !NOT_A_FILE.test(f) && !f.includes("..") && !f.startsWith("/"));
  return names.length === 1 ? names[0]! : null;
}

export interface TextFile {
  path: string;
  content: string;
}

/**
 * Whole files a model showed in its reply instead of saving them, each in a code block that is given a name: in the block's first
 * line ("```js src/app.js"), in the line above it ("**src/app.js**"), or in a comment that opens it ("// src/app.js"). Blocks
 * without a name, shell commands and code with parts left out are not files. `rest` is the reply with the files' code taken out.
 */
export function filesInText(reply: string): { files: TextFile[]; rest: string } {
  const files = new Map<string, string>();
  const rest = reply.replace(/(^|\n)([^\n]*)\n((?:[ \t]*\n)?)(`{3,})([^\n`]*)\n([\s\S]*?)\n?\4(?=\s*(?:\n|$))|(^)(`{3,})([^\n`]*)\n([\s\S]*?)\n?\8(?=\s*(?:\n|$))/g, (whole: string, ...g: (string | undefined)[]) => {
    const above = g[1] ?? "";
    const info = (g[4] ?? g[8] ?? "").trim();
    const code = g[5] ?? g[9] ?? "";
    const language = /^[\w+#-]*/.exec(info)?.[0] ?? "";
    const first = code.split("\n", 1)[0] ?? "";
    const comment = /^\s*(?:\/\/|#(?!!|include|define|import)|<!--|\/\*|--|;)\s*(?:file(?:name|path)?\s*:\s*)?([\w./-]+)\s*(?:-->|\*\/)?\s*$/i.exec(first)?.[1];
    const path = fileNamed(info) ?? (above.length <= 140 ? fileNamed(above) : null) ?? (comment === undefined ? null : fileNamed(comment));
    if (path === null || code.trim() === "" || PARTIAL.test(code) || (SHELL.test(language) && !/\.(?:sh|ps1|txt|bat)$/i.test(path))) return whole;
    files.set(path, code + "\n");
    return (g[0] ?? "") + above + "\n";
  });
  return { files: [...files].map(([path, content]) => ({ path, content })), rest: files.size === 0 ? reply : rest.replace(/\n{3,}/g, "\n\n").trim() };
}
