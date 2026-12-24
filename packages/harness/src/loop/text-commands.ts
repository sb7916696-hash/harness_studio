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
const START = /(?:^|\n|[.:!?]\s)[ \t]*(<tool_call>|<function=)/;
const CLOSERS = /^(?:\s*<\/[^<>]{0,60}>)*\s*/;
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

/** One command at the start of `text`, and how much of it that was; null when there is none that can be read. */
function readOne(text: string): { call: TextCommand; length: number } | null {
  const named = FUNCTION.exec(text);
  if (named !== null) {
    const input = Object.fromEntries([...named[2]!.matchAll(PARAMETER)].map((m) => [m[1]!, value(m[1]!, m[2]!)]));
    return { call: { name: named[1]!, input }, length: named[0].length };
  }
  const open = /^<tool_call>\s*(?=\{)/.exec(text);
  if (open === null) return null;
  const end = objectEnd(text, open[0].length);
  if (end < 0) return null;
  try {
    const parsed = parseCommandJson(text.slice(open[0].length, end)) as { name?: unknown; arguments?: unknown; input?: unknown; parameters?: unknown; args?: unknown };
    const given = parsed.arguments ?? parsed.input ?? parsed.parameters ?? parsed.args ?? {};
    const input = typeof given === "string" ? parseCommandJson(given) : given;
    if (typeof parsed.name !== "string" || typeof input !== "object" || input === null || Array.isArray(input)) return null;
    return { call: { name: parsed.name, input: input as Record<string, unknown> }, length: end };
  } catch {
    return null;
  }
}

export function commandsInText(reply: string, toolNames: ReadonlySet<string>): TextCommands {
  const none: TextCommands = { calls: [], rest: reply, unreadable: false };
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
  return /<\/(?:tool_call|function|parameter)>\s*$|^<(?:tool_call|function=)[^\n]*$/.test(reply.slice(at).trim()) ? { ...none, unreadable: true } : none;
}

const MAKES = /\b(?:build|create|write|make|implement|generate|scaffold|set up|develop|add|code)\b/i;
/** Asked about, not asked for. */
const ASKS_ABOUT = /^\s*(?:how|what|why|when|where|which|who|explain|describe|does|do|is|are|should|tell me)\b/i;
const FILE_NAME = /(?<![\w./:@\\-])(?:[\w.-]+\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|py|java|kt|go|rs|rb|php|cs|c|h|cpp|hpp|swift|dart|lua|sh|ps1|sql|html?|s?css|vue|svelte|json|ya?ml|toml|md|txt|csv|xml|env|ini)(?![\w/-]|\.\w)/gi;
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
