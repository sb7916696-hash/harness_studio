/**
 * A sign-in-only CLI agent (agy, Codex, Claude Code) used as a plain model: Harness-Studio stays the
 * head and runs every tool; the agent only thinks and answers.
 *
 * Each step, the agent gets Harness-Studio's tool list and the conversation so far (with the results
 * of the tools Harness-Studio ran), in its read-only / plan mode so it can't change anything itself,
 * and is told to reply either with an answer or with commands in this form:
 *
 *   <tool_call>{"name": "Write", "arguments": {"file_path": "a.js", "content": "..."}}</tool_call>
 *
 * The commands become ordinary tool calls in Harness-Studio's loop, which runs them with its own
 * permissions and checkpoints and sends the results back on the next step.
 */
import crypto from "node:crypto";
import type { CanonicalMessage } from "@harness-studio/shared";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { DEFAULT_SYSTEM_PROMPT, parseCommandJson } from "@harness-studio/harness";
import { CLI_AGENTS } from "../agents.js";
import { APPROVAL_RE, extractAnswer } from "../connectors/text.js";
import { detectMissing, retryMessage } from "./bridge.js";
import { createRunSandbox, forbiddenIn } from "./run-sandbox.js";
import { runHeadless, type Runner } from "./transports.js";

const RESULT_MAX = 4_000;
// The whole prompt has to fit a Windows command line (about 28k characters) to go inline:
// Harness-Studio's system prompt gets about half, the conversation the rest.
const DEFAULT_INPUT_CHARS = 28_000;
/** Over a live connection (ACP) the prompt is not on a command line: about 40,000 tokens, which every such agent's model takes. */
export const LIVE_INPUT_CHARS = 160_000;
/** One tool result over a live connection: most source files whole. */
export const LIVE_RESULT_MAX = 30_000;

/** The share of an app's input limit Harness-Studio's system prompt and the conversation get (13k and 11k of 28k by default). */
export function inputLimits(maxInputChars: number | null | undefined): { system: number; transcript: number } {
  const total = maxInputChars ?? DEFAULT_INPUT_CHARS;
  return { system: Math.floor((total * 13) / 28), transcript: Math.floor((total * 11) / 28) };
}

/**
 * Harness-Studio's system prompt for a CLI model. If it is too long, the middle goes: the start (who Harness-Studio
 * is, how it works, the mode) and the end (the part written for this prompt) are what matter most.
 */
export function systemPart(system: string, max = inputLimits(null).system): string {
  if (system.length <= max) return system;
  const tail = Math.min(3_000, Math.floor(max * 0.23));
  return system.slice(0, max - tail) + "\n[…]\n" + system.slice(-tail);
}

function toolList(req: HarnessModelRequest): string {
  // Outside plan mode there is no plan to hand in: a text-command app that sees the tool wastes a whole run on it.
  const planning = (req.system ?? "").includes("# Mode: Plan");
  return (req.tools ?? [])
    .filter((t) => planning || t.name !== "ExitPlanMode")
    .map((t) => {
      const params = (t.parameters as unknown as { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } | undefined) ?? {};
      const fields = Object.entries(params.properties ?? {}).map(([k, v]) => k + ((params.required ?? []).includes(k) ? "" : "?") + (v.type !== undefined ? ": " + v.type : ""));
      return "- " + t.name + "(" + fields.join(", ") + "): " + (t.description ?? "").split("\n")[0]!.slice(0, 160);
    })
    .join("\n");
}

/** The main tools as usual, the others by name with what they take. */
function shortToolList(req: HarnessModelRequest): string {
  const lines = toolList(req).split("\n");
  const main = lines.filter((l) => MAIN_TOOLS.has(/^- (\w+)/.exec(l)?.[1] ?? ""));
  const rest = lines.filter((l) => !main.includes(l)).map((l) => /^- (.*?\)):/.exec(l)?.[1] ?? "").filter((l) => l !== "");
  return main.join("\n") + (rest.length > 0 ? "\nAlso, used the same way: " + rest.join("; ") : "");
}

function transcript(messages: CanonicalMessage[], max = inputLimits(null).transcript, dropped?: string[]): string {
  const resultMax = max >= inputLimits(LIVE_INPUT_CHARS).transcript ? LIVE_RESULT_MAX : RESULT_MAX;
  const lines: string[] = [];
  /** Where the user's own requests stand (not the harness's notes, which also come as user messages). */
  const requests: number[] = [];
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind === "text" && b.text.trim() !== "") {
        if (m.role === "user" && !/^<(?:harness_reminder|hook_feedback|hook_context)>/.test(b.text.trimStart())) requests.push(lines.length);
        lines.push((m.role === "user" ? "USER: " : "YOU: ") + b.text.trim());
      }
      else if (b.kind === "tool_use") lines.push("YOU: <tool_call>" + JSON.stringify({ name: b.toolName, arguments: b.input }) + "</tool_call>");
      else if (b.kind === "tool_result") {
        const text = b.content.map((c) => (c.kind === "text" ? c.text : "[" + c.kind + "]")).join("\n");
        let formatted = "RESULT (" + (b.isError ? "error" : "ok") + "): " + (text.length > resultMax ? text.slice(0, resultMax) + "\n[cut]" : text);
        if (b.isError && /not been Read this turn\. Use the Read tool first/i.test(text)) {
          const m = /Cannot edit ([^:]+):/i.exec(text);
          const file = m?.[1]?.trim() ?? "the file";
          formatted += "\n-> To recover, first Read the file with: <tool_call>{\"name\": \"Read\", \"arguments\": {\"file_path\": \"" + file + "\"}}</tool_call>\nThen inspect its contents and use Edit.";
        }
        lines.push(formatted);
      }
    }
  }
  const out = lines.join("\n\n");
  if (out.length <= max) return out;
  // The newest steps matter most: older ones are cut first. What the user asked for is never cut with them, however long ago it was:
  // without it a model sees results and guesses what they are for.
  const wanted = [...new Set([requests[0], requests.at(-1)])].filter((i): i is number => i !== undefined);
  const share = Math.floor((max * 0.4) / Math.max(1, wanted.length));
  let start = out.length;
  let from = lines.length;
  const tailStart = (room: number): number => {
    start = out.length;
    for (from = lines.length; from > 0; from--) {
      const size = lines[from - 1]!.length + 2;
      if (out.length - (start - size) > room) break;
      start -= size;
    }
    return Math.max(0, out.length - room);
  };
  const shorten = (text: string): string => (text.length <= share ? text : text.slice(0, Math.floor(share * 0.75)) + "\n[cut]\n" + text.slice(-Math.floor(share * 0.25)));
  const all = wanted.map((i) => ({ i, text: shorten(lines[i]!) }));
  tailStart(max - all.reduce((n, w) => n + w.text.length + 2, 0));
  const pinned = all.filter((w) => w.i < from);
  const cutAt = tailStart(max - pinned.reduce((n, w) => n + w.text.length + 2, 0));
  dropped?.push("earlier steps of the conversation (" + (out.length - max) + " characters)");
  return [...pinned.map((w) => w.text), "[earlier steps cut]\n" + out.slice(cutAt)].join("\n\n");
}

/** Every reply costs a whole run of the app, so the work is asked for in as few replies as possible. */
const BATCH = "Each reply takes a long time, so do more than one thing in it: when several files are needed, send up to four Write commands in this reply, with their full contents. Do not announce what you will do and do not write examples: send the real commands.";

/** A chat app keeps the conversation and has no short output limit, so everything can come at once. */
const ALL_AT_ONCE = "Each reply takes a long time, so give everything the task needs in this one reply: every file with its full contents, then the commands that run and test it. Do not announce what you will do and do not write examples: send the real commands.";

/** The command shown in the instructions. */
const EXAMPLE = { file_path: "hello.js", content: "console.log(1)" };

/** Whether a command is the instructions' example sent back, or holds "..." instead of a value. */
export function isExample(call: { name: string; args: unknown }): boolean {
  const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;
  if (Object.values(args).some((v) => typeof v === "string" && /^\s*(?:\.{3}|\u2026)\s*$/.test(v))) return true;
  return call.name === "Write" && args.file_path === EXAMPLE.file_path && args.content === EXAMPLE.content;
}

/** Tools a chat app is told about in full; the rest are only named. */
const MAIN_TOOLS = new Set(["Read", "Write", "Edit", "Glob", "Grep", "Bash", "TodoWrite", "AskUser", "ExitPlanMode", "WebSearch", "Skill", "Task"]);
const SHORT_RULES = [
  "How to work: read a file before you change it, and change only what the task needs. Only commands change anything: never say a file was made or a test passed unless a result shows it.",
  "In a new project put each file in the usual folder for its kind, with a README.md. Then run it and its tests with Bash, read the errors, and fix them. Never build in secrets or passwords.",
  "Work in big steps, keep going until the whole request is done, and keep the final answer short.",
].join("\n");

/**
 * The system prompt for a chat window. Every character is typed into the app, read by its model again in each step, and stays in the
 * chat, so Harness-Studio's general rules (about 9,000 characters) become a few lines. What belongs to this project and this task stays.
 */
export function shortSystem(system: string, max = 5_000): string {
  const general = DEFAULT_SYSTEM_PROMPT.replace(/\s+/g, " ");
  const own = system.split(/\n(?=# )/).filter((part) => {
    const flat = part.replace(/\s+/g, " ").trim();
    return flat !== "" && !general.includes(flat) && !(flat.length > 400 && general.includes(flat.slice(0, 200)));
  });
  return SHORT_RULES + "\n\n" + systemPart(own.join("\n").trim(), max);
}

/** The next step in a chat the app still has in front of it: only what happened since its last reply. */
export function followUpPrompt(fresh: CanonicalMessage[], files: boolean): string {
  return [
    "Harness-Studio carried out your last reply. What happened:",
    "",
    transcript(fresh.filter((m) => m.role !== "assistant")),
    "",
    "Go on with the same task in the same form: " + (files ? "new or replaced files as `File: path` with one code block under it, everything else" : "everything") + " as <tool_call>{\"name\": \"Bash\", \"arguments\": {\"command\": \"npm test\"}}</tool_call> inside a code block. Do as much as you can in this reply. When the whole request is done and checked, answer in one or two sentences with no commands.",
  ].join("\n");
}

/** The whole prompt for one step. */
export function textModePrompt(req: HarnessModelRequest, structured = false, mayAct = false, maxInputChars?: number | null, short = false): string {
  return textModeReport(req, structured, mayAct, maxInputChars, short).prompt;
}

/** The prompt for one step, fitted to the app's input limit, and what was left out to fit it. */
export function textModeReport(req: HarnessModelRequest, structured = false, mayAct = false, maxInputChars?: number | null, short = false): { prompt: string; dropped: string[] } {
  const limits = inputLimits(maxInputChars);
  const dropped: string[] = [];
  const sys = req.system !== undefined && req.system !== "" ? (short ? shortSystem(req.system) : systemPart(req.system, limits.system)) : "";
  if (!short && req.system !== undefined && sys.length < req.system.length) dropped.push("the middle of Harness-Studio's system prompt (" + (req.system.length - sys.length) + " characters)");
  const convo = transcript(req.messages, limits.transcript, dropped);
  const how = structured
    ? [
        "To have Harness-Studio do something, put the commands in your reply's tool_calls list, e.g.",
        '{"name": "Write", "arguments": {"file_path": "hello.js", "content": "console.log(1)"}}',
        "Harness-Studio runs them and shows you the results. When the task is done, give a short answer in text and an empty tool_calls list.",
        BATCH,
      ]
    : [
        "To have Harness-Studio do something, reply with one or more commands, each on its own line, exactly like:",
        '<tool_call>{"name": "Write", "arguments": {"file_path": "hello.js", "content": "console.log(1)"}}</tool_call>',
        "Harness-Studio runs them and shows you the results. When the task is done, reply with a short answer for the user and no commands.",
        short ? ALL_AT_ONCE : BATCH,
      ];
  const prompt = [
    "You are the brain inside Harness-Studio, a coding harness; Harness-Studio is the harness that uses you. It holds the tools, the conversation and the rules below, and runs the tools you ask for.",
    // Strict unless the user let this agent edit files itself: a model told it may act tries to,
    // has its tools denied in plan / read-only mode, and returns an empty answer (agy, 2026-11-08).
    mayAct
      ? "Ask Harness-Studio to act through commands. If you do change something yourself, say exactly what you changed so Harness-Studio can keep track."
      : "Do NOT use any tool of your own and do not change any file yourself: your own tools are switched off, including any native or function tools you see. Write each command as plain text in your reply. Only think, and reply with commands for Harness-Studio.",
    "",
    ...how,
    "",
    "Harness-Studio's tools:",
    short ? shortToolList(req) : toolList(req),
    "",
    sys !== "" ? "Harness-Studio's system prompt:\n" + sys + "\n" : "",
    ...(dropped.length > 0 ? ["[Harness-Studio left out to fit this app's input limit: " + dropped.join("; ") + ". Ask for anything you miss with the Read tool.]", ""] : []),
    "The conversation so far:",
    convo,
    "",
    "Your reply (commands, or the final answer):",
  ].join("\n");
  return { prompt, dropped };
}

const CALL = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
/** What stands before a command on its line when it is only being quoted. */
const QUOTED = /(?:YOU:|`)[ \t]*$|^[ \t]*(?:\d+\.|[-*])[ \t]+(?:[^<]*)$/;

/** Whether the beginning of a reply is missing: a command ends in it that never began. */
export function lostItsStart(reply: string): boolean {
  const close = reply.indexOf("</tool_call>");
  const open = reply.indexOf("<tool_call>");
  return close >= 0 && (open < 0 || open > close);
}

/** Splits a reply into the text and the commands in it. */
export function parseReply(reply: string): { text: string; calls: Array<{ name: string; args: unknown }> } {
  const calls: Array<{ name: string; args: unknown }> = [];
  const text = reply.replace(CALL, (_all, body: string, offset: number) => {
    // A command quoted while talking about it ("YOU: …", inline code, a list entry) is an earlier step, not a new one.
    const before = reply.slice(reply.lastIndexOf("\n", offset - 1) + 1, offset);
    if (QUOTED.test(before)) return _all;
    try {
      const parsed = parseCommandJson(body) as { name?: unknown; arguments?: unknown; input?: unknown };
      if (typeof parsed.name === "string") calls.push({ name: parsed.name, args: parsed.arguments ?? parsed.input ?? {} });
    } catch {
      // Another form some models use: Name<param_key>k</param_key><param_value>v</param_value>…
      const named = /^([A-Za-z_][\w.-]*)\s*(?=<param_key>)/.exec(body);
      if (named === null) return _all; // not a command after all: left in the text
      const args: Record<string, string> = {};
      for (const m of body.matchAll(/<param_key>([\s\S]*?)<\/param_key>\s*<param_value>([\s\S]*?)<\/param_value>/g)) args[m[1]!.trim()] = m[2]!;
      calls.push({ name: named[1]!, args });
    }
    return "";
  });
  // Some copy the conversation's "YOU:" label into their own reply.
  return { text: misclosed(text, calls).replace(/^(?:YOU:[ \t]*)+|(?:\s*YOU:)+\s*$/g, "").trim(), calls };
}

/** Where the JSON object that starts at `from` ends (the index after its last brace), or -1 when it is not complete. */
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

/**
 * Some models write the command and then close it with their own markup instead of `</tool_call>`. A complete command object that
 * is followed by nothing but closing tags (or the next command) is still a command; a cut-off one, or one inside prose, is not.
 */
function misclosed(text: string, calls: Array<{ name: string; args: unknown }>): string {
  let rest = text;
  for (let at = rest.indexOf("<tool_call>"); at >= 0; ) {
    const open = rest.indexOf("{", at);
    const end = open >= 0 && rest.slice(at + 11, open).trim() === "" ? objectEnd(rest, open) : -1;
    const tail = end >= 0 ? /^(?:\s*<\/[^<>]{0,60}>)*\s*(?=$|<tool_call>)/.exec(rest.slice(end)) : null;
    let taken = false;
    if (tail !== null) {
      try {
        const parsed = parseCommandJson(rest.slice(open, end)) as { name?: unknown; arguments?: unknown; input?: unknown };
        if (typeof parsed.name === "string") {
          calls.push({ name: parsed.name, args: parsed.arguments ?? parsed.input ?? {} });
          rest = rest.slice(0, at) + rest.slice(end + tail[0].length);
          taken = true;
        }
      } catch { /* not a command: left in the text */ }
    }
    at = rest.indexOf("<tool_call>", taken ? at : at + 11);
  }
  return rest;
}

/**
 * The reply's shape, for agents whose help offers a way to hold them to one (`--json-schema`,
 * `--output-schema`…). connect.ts finds out whether an agent has one; nothing here is per agent.
 */
export const REPLY_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", description: "Your words to the user (the final answer when there are no tool calls)." },
    tool_calls: { type: "array", items: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name", "arguments"] } },
  },
  required: ["text", "tool_calls"],
};

type Parsed = { text: string; calls: Array<{ name: string; args: unknown }> };

function fromShape(out: { text?: unknown; tool_calls?: unknown }): Parsed {
  const calls = Array.isArray(out.tool_calls)
    ? out.tool_calls.flatMap((c: { name?: unknown; arguments?: unknown }) => (typeof c?.name === "string" ? [{ name: c.name, args: c.arguments ?? {} }] : []))
    : [];
  return { text: typeof out.text === "string" ? out.text.trim() : "", calls };
}

/** Every JSON object in a printout: the whole of it, or one per line (stream / log output). */
function jsonObjects(raw: string): unknown[] {
  const found: unknown[] = [];
  const tryParse = (s: string) => {
    try {
      found.push(JSON.parse(s));
      return true;
    } catch {
      return false;
    }
  };
  const start = raw.indexOf("{");
  if (start >= 0 && tryParse(raw.slice(start, raw.lastIndexOf("}") + 1))) return found;
  for (const line of raw.split(/\r?\n/)) if (line.trim().startsWith("{")) tryParse(line.trim());
  return found;
}

/**
 * A reply in a forced shape, as the agents print it: the shape itself (`{text, tool_calls}`), or
 * a JSON result carrying it in `structured_output`, or a JSON result whose text (`response`,
 * `result`, `text`) holds `<tool_call>` commands. Null when none of these is there.
 */
export function parseStructured(raw: string): Parsed | null {
  const objects = jsonObjects(raw).filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null);
  for (const o of [...objects].reverse()) {
    if (Array.isArray(o.tool_calls)) return fromShape(o);
    const inner = o.structured_output;
    if (typeof inner === "object" && inner !== null) return fromShape(inner as Record<string, unknown>);
  }
  for (const o of [...objects].reverse()) {
    for (const key of ["response", "result", "text"]) {
      const v = o[key];
      if (typeof v !== "string" || v.trim() === "") continue;
      const nested = jsonObjects(v).find((x): x is Record<string, unknown> => typeof x === "object" && x !== null && Array.isArray((x as Record<string, unknown>).tool_calls));
      return nested !== undefined ? fromShape(nested) : parseReply(v);
    }
  }
  return null;
}

/** How Harness-Studio reaches one agent as a model, as connect.ts worked it out. */
export interface Way {
  /** The whole command line; `{prompt}` and `{schema}` are filled in for each run. */
  args: string[];
  /** The task itself goes on the command line rather than in a file the agent must read. */
  inline: boolean;
  /** The agent is held to REPLY_SCHEMA. */
  structured: boolean;
  /** The user let this agent edit files itself: it is told it may (otherwise: own tools off). */
  mayAct?: boolean;
  /** How it is reached, for honest labels: CLI-HEADLESS (one-shot), LOCAL-HTTP (its own server), CLI-ACP. */
  transport?: "CLI-HEADLESS" | "LOCAL-HTTP" | "CLI-ACP" | "MCP-SERVER" | "PTY" | "DESKTOP";
  /** The program for MCP-SERVER and PTY ways (args are the way's own). */
  file?: string;
  /**
   * How the program prints its answer: "json" (one object) or "ndjson" (one event per line, e.g. stream-json). The answer text is read
   * out of that envelope (connectors/text.ts extractAnswer) before commands are parsed. Absent or "text": the plain printout.
   */
  parser?: "json" | "ndjson";
  /**
   * A way found by the connector layer that the connector's own runner executes (local HTTP server): the resolved program and the
   * planned way. Never set for the OpenCode serve way, which has its own client.
   */
  connector?: { target: unknown; planned: unknown };
  /**
   * The CLI was proved against the harness's local OpenAI-compatible endpoint (router/local-endpoint.ts): these variables, arguments and
   * files (in a harness-owned folder) point it there on every run. Set only after the endpoint's request counter moved during the proof.
   */
  inject?: { env: Record<string, string>; args: string[]; via: string; confidence: string; endpoint: string };
}

/** How one CLI call is launched, worked out by the control (cli-control.ts): the session's name, the verified model and effort, and the bridge's supply. */
export interface CliLaunch {
  /** The purpose title of the session (also kept in the sandbox record). */
  title?: string;
  /** Arguments added to the command line for this run: the app's own name, model and effort options. Never a resume flag. */
  extraArgs?: string[];
  /** The files block the bridge supplies when the app says it could not reach them; one retry at most. */
  supply?: () => string | Promise<string>;
  /** What the launch did, in words (for the decision log and the chat). */
  onNote?: (note: string) => void;
  /**
   * Asked once when the app's reply says it needs approval: the router's gate (approval-gate.ts gateApproval, which goes through
   * wayMayAct and the consent rule) decides. Allowed: one more fresh call with its flag. Not allowed: the reply stays a failure.
   */
  approvalGate?: () => { allowed: boolean; args: string[]; reason: string };
}

/**
 * Token counts from the `usage` field of an agent's JSON result (agy: `usage.input_tokens`,
 * `usage.output_tokens`, with `conversation_id`), keyed by the agent's own id for that call so it
 * is stored once. Null when the result has no such field: then the count is unknown, not guessed.
 */
export function structuredUsage(raw: string): { input: number; output: number; id: string } | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  try {
    const o = JSON.parse(raw.slice(start, raw.lastIndexOf("}") + 1)) as { usage?: { input_tokens?: unknown; output_tokens?: unknown }; conversation_id?: unknown; session_id?: unknown };
    const u = o.usage;
    if (u === undefined || typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") return null;
    const id = typeof o.conversation_id === "string" ? o.conversation_id : typeof o.session_id === "string" ? o.session_id : crypto.randomUUID();
    return { input: u.input_tokens, output: u.output_tokens, id };
  } catch {
    return null;
  }
}

/** The agent's own report that the call failed, or null when it answered. */
export function reportedFailure(raw: string, exitCode: number): string | null {
  const start = raw.indexOf("{");
  if (start >= 0) {
    try {
      const o = JSON.parse(raw.slice(start, raw.lastIndexOf("}") + 1)) as { is_error?: unknown; status?: unknown; result?: unknown; response?: unknown; error?: unknown; structured_output?: unknown; denied_actions?: unknown };
      // Only an agent's result object (not a command printed as text, which is JSON too).
      if (!["status", "is_error", "response", "result"].some((k) => k in o)) return null;
      const failed = o.is_error === true || (typeof o.status === "string" && !/^(?:success|ok|completed)$/i.test(o.status));
      // `error` may be an object ({"message": ...}, Qwen Code): its message, not "[object Object]".
      const errText = typeof o.error === "object" && o.error !== null ? ((o.error as { message?: unknown }).message ?? JSON.stringify(o.error)) : o.error;
      if (failed) return String(o.result ?? errText ?? o.response ?? o.status).replace(/\s+/g, " ").trim().slice(0, 300);
      // "SUCCESS" with nothing in it is no answer: the agent tried a tool of its own, had it denied
      // in plan mode, and stopped (agy, 2026-11-08 — its raw JSON was then shown as the reply).
      const said = [o.response, o.result].some((v) => typeof v === "string" && v.trim() !== "") || (o.structured_output !== undefined && o.structured_output !== null);
      if (!said) {
        const denied = Array.isArray(o.denied_actions) ? o.denied_actions.map((a: { display_name?: unknown; action?: unknown }) => String(a.display_name ?? a.action)).join(", ") : "";
        return "empty answer" + (denied !== "" ? ": it tried its own " + denied + ", which was denied (its tools are off)" : "");
      }
      return null;
    } catch { /* not one JSON result: plain text */ }
  }
  if (exitCode !== 0 && parseReply(raw).calls.length === 0) return ("exit " + exitCode + ": " + raw.replace(/\s+/g, " ").trim()).slice(-300);
  return null;
}

/** One step of a CLI agent as a model, as provider events Harness-Studio's loop understands. */
/** An agent's own wrapping around a prompt (tags in capitals, alone on their lines), which some repeat in their answers. Code blocks stay as they are. */
export function withoutWrapping(text: string): string {
  const parts = text.split(/(```[\s\S]*?(?:```|$))/);
  const clean = parts.map((p, i) => (i % 2 === 1 ? p : p.replace(/^[ \t]*<([A-Z]+(?:_[A-Z]+)+)>[ \t]*\n[\s\S]*?^[ \t]*<\/\1>[ \t]*$\n?/gm, "").replace(/^[ \t]*<\/?[A-Z]+(?:_[A-Z]+)+>[ \t]*$\n?/gm, "")));
  return clean.join("") === text ? text : clean.join("").trim();
}

export async function* cliTextStream(agentId: string, model: string | null, req: HarnessModelRequest, cwd: string, signal: AbortSignal, run: Runner = runHeadless, way?: Way, launch?: CliLaunch): AsyncGenerator<ProviderEvent> {
  let reply = "";
  let exit = null as { code: number | null; stderr: string } | null;
  const structured = way?.structured === true;
  // Everything this call needs lives in one harness-owned directory per call, removed when the call ends
  // (docs/engineering/SESSION_ISOLATION.md): its reply-schema file has a name no other call shares.
  // A harness call starts a NEW session: never --continue / --resume or the like, whoever built the line.
  const def = CLI_AGENTS.find((d) => d.id === agentId);
  const resumes = forbiddenIn(agentId, [...(way?.args ?? def?.args("{prompt}", "read", "") ?? []), ...(launch?.extraArgs ?? [])]);
  if (resumes.length > 0) {
    yield { type: "error", error: { kind: "invalid_request", detail: "Refusing to run " + agentId + " with " + resumes.join(", ") + ": a harness call never resumes the user's session." } };
    return;
  }
  const baseTask = textModePrompt(req, structured, way?.mayAct === true);
  const once = async function* (task: string, more: string[] = []): AsyncGenerator<ProviderEvent> {
    reply = "";
    exit = null;
    const sandbox = createRunSandbox({ taskId: crypto.randomUUID(), agentId });
    try {
      if (launch?.title !== undefined) sandbox.record({ title: launch.title, freshSession: true });
      const schemaFile = way?.args.includes("{schema}") === true ? sandbox.schemaFile(REPLY_SCHEMA) : "";
      // Read-only: it may look at files to understand them, but Harness-Studio does every change. `env` is the
      // sandbox's (its config and history files, TEMP); runHeadless applies it when its request has `env`.
      const request = { agentId, model, task, cwd, access: "read" as const, signal, env: { ...sandbox.env(), ...(way?.inject?.env ?? {}) }, ...((launch?.extraArgs?.length ?? 0) + (way?.inject?.args.length ?? 0) + more.length > 0 ? { extraArgs: [...(launch?.extraArgs ?? []), ...(way?.inject?.args ?? []), ...more] } : {}), ...(more.length > 0 ? { approvedArgs: more } : {}), ...(way !== undefined ? { way: { args: way.args, inline: way.inline }, schema: { file: schemaFile, json: JSON.stringify(REPLY_SCHEMA) } } : {}) };
      // A long answer shows that it is coming: said only when there is new output, so a hung program stays silent.
      let toldAt = Date.now();
      for await (const chunk of run(request)) {
        if (chunk.type === "text") {
          reply += chunk.text;
          if (Date.now() - toldAt >= 10_000) {
            toldAt = Date.now();
            yield { type: "thinking-delta", text: agentId + ": working, " + reply.length + " characters of output so far\n" };
          }
        }
        else if (chunk.type === "exit") exit = { code: chunk.code, stderr: chunk.stderr };
      }
    } finally {
      sandbox.dispose();
    }
  };
  yield* once(baseTask);
  // The app asked for approval: a flag that answers it is applied only through the router's gate (wayMayAct + consent), once, fresh.
  if (!signal.aborted && launch?.approvalGate !== undefined && APPROVAL_RE.test(reply)) {
    const gate = launch.approvalGate();
    launch.onNote?.("the app asked for approval: " + gate.reason);
    if (gate.allowed) yield* once(baseTask, gate.args);
  }
  // The app said it could not reach the files (or the like): exactly one more FRESH call that supplies them, never a loop.
  if (!signal.aborted && launch?.supply !== undefined && reportedFailure(reply, exit?.code ?? 0) === null) {
    const missing = detectMissing((parseStructured(reply) ?? parseReply(reply)).text);
    if (missing.length > 0) {
      let supplied = "";
      try {
        supplied = await launch.supply();
      } catch { /* nothing to supply: the retry still says what is handled */ }
      launch.onNote?.("the app said it could not reach " + missing.join(", ") + ": Harness-Studio supplied it in one more fresh call");
      yield* once(baseTask + "\n\n" + retryMessage(missing, supplied));
    }
  }
  if (signal.aborted) return;
  // The agent doesn't say which model answered (agy's JSON has no model field): the one asked for.
  yield { type: "answered-by", appId: agentId, modelId: model, transport: way?.transport ?? "CLI-HEADLESS", modelSource: "requested" };
  // Tokens only from a structured field of its JSON result, never parsed out of free text.
  const usage = structuredUsage(reply);
  if (usage !== null) yield { type: "usage", inputTokens: usage.input, outputTokens: usage.output, callId: agentId + "-" + usage.id, source: "agent-report", includesAgentOverhead: true };
  if (reply.trim() === "") {
    yield { type: "error", error: { kind: "network", detail: (exit?.stderr ?? "").replace(/\s+/g, " ").trim().slice(-300) || "no answer" } };
    return;
  }
  // The agent said it failed: its JSON result is marked as an error (Claude Code: `is_error: true`,
  // agy: a `status` other than SUCCESS), or it exited with an error code. What it printed is then
  // its error report, read as an error, not as an answer.
  const failedReport = reportedFailure(reply, exit?.code ?? 0);
  if (failedReport !== null) {
    yield { type: "error", error: { kind: "invalid_request", detail: failedReport } };
    return;
  }
  // A structured printout (json / stream-json envelope): the answer is read out of it first; an envelope with no answer in it is not a reply.
  let answerText = reply;
  if (way?.parser !== undefined) {
    answerText = extractAnswer(reply, way.parser);
    if (answerText === "") {
      yield { type: "error", error: { kind: "network", detail: "its " + way.parser + " output held no answer text. " + (exit?.stderr ?? "").replace(/\s+/g, " ").trim().slice(-200) } };
      return;
    }
  }
  const shaped = parseStructured(reply);
  const { text: said, calls } = way?.parser !== undefined ? (shaped !== null && shaped.calls.length > 0 ? shaped : parseReply(answerText)) : (shaped ?? parseReply(answerText));
  const text = withoutWrapping(said);
  if (text === "" && calls.length === 0) {
    // e.g. the agent used a tool of its own, had it denied, and gave back an empty answer.
    yield { type: "error", error: { kind: "network", detail: "empty answer. " + (exit?.stderr ?? "").replace(/\s+/g, " ").trim().slice(-240) } };
    return;
  }
  // A command that is only the instructions' own example, or has "..." where its content belongs, is not one: it never runs.
  const real = calls.filter((c) => !isExample(c));
  if (text !== "") yield { type: "text-delta", text };
  else if (real.length === 0 && calls.length > 0) yield { type: "text-delta", text: "<tool_call>(an example command, not run)</tool_call>" };
  for (const call of real) yield { type: "tool-call", id: "cli_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
  yield { type: "finish", reason: real.length > 0 ? "tool_use" : "stop" };
}
