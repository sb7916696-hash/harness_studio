/**
 * A CLI agent as Harness-Studio's brain over ONE live ACP session (ladder step "CLI-ACP").
 *
 * Why: each one-shot run (`agy -p …`) starts the agent from nothing, re-sends the whole conversation
 * and its own ~25k-token hidden prompt, and prints only at the end: 70–200 s per step, silent. Over
 * ACP the agent starts once (agy: 10.6 s) and keeps the conversation, so each later step sends only
 * what is new (Harness-Studio's tool results), and its thoughts stream as they come. Measured on this
 * machine (2026-11-08): step 1 83.6 s, step 2 33.5 s, in the same session.
 *
 * Harness-Studio stays the head: the agent's requests to edit, delete or run anything are refused (reading
 * and searching are allowed, they change nothing), and a refusal no longer ends the turn with an
 * empty answer as it does in headless mode: the agent carries on and replies with commands that
 * Harness-Studio runs with its own tools, permissions and checkpoints. A file change it asked for with its
 * own tool is taken as such a command (proposedCommands).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import type { CanonicalMessage } from "@harness-studio/shared";
import { AcpClient, inside } from "../acp.js";
import { acpCommand, agentEnv, OPENCODE_BRAIN_AGENT } from "../agents.js";
import { LIVE_INPUT_CHARS, LIVE_RESULT_MAX, parseReply, parseStructured, textModePrompt, isExample, withoutWrapping } from "./cli-text.js";
import { createRunSandbox } from "./run-sandbox.js";

/** Kinds of the agent's own tool requests that change nothing, so they are allowed. */
const SAFE_KINDS = new Set(["read", "search", "think", "fetch"]);
/**
 * A chat's live session stays open while active, then closes after 15 min idle
 * (and at most MAX_LIVE are kept) so laptop RAM isn't held by idle child trees.
 */
const IDLE_CLOSE_MS = 15 * 60_000;
const MAX_LIVE = 3;

/** One file change an agent asked to make with its own tool, as the Harness-Studio command that does the same. */
export interface ProposedCommand {
  name: "Write" | "Edit";
  file: string;
  args: Record<string, unknown>;
}

const textOf = (o: Record<string, unknown>, ...keys: string[]): string | undefined => {
  for (const k of keys) if (typeof o[k] === "string") return o[k] as string;
  return undefined;
};

const onDisk = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/**
 * The Harness-Studio commands that do what a refused `edit` request wanted: from the protocol's diff content (`path`, `oldText`,
 * `newText`), else from the tool's input. Only a change that can be read without guessing, inside the workspace, not a secret
 * file, with a tool Harness-Studio offered in this step (none in plan mode). Anything else yields nothing and stays refused.
 */
export function proposedCommands(req: { kind: string; rawInput?: unknown; content?: unknown }, cwd: string, offered: ReadonlySet<string>): ProposedCommand[] {
  if (req.kind !== "edit") return [];
  const out: ProposedCommand[] = [];
  const add = (file: string, before: string | undefined, after: string, whole: boolean): void => {
    let full: string;
    try {
      full = inside(cwd, file);
    } catch {
      return;
    }
    const now = onDisk(full);
    // A whole new text: the file is new or empty, the tool said it writes the whole file, or the old text given is all of it.
    if (whole || ((before === undefined || before === "") && (now === null || now === "")) || (before !== undefined && before !== "" && now === before)) {
      if (offered.has("Write")) out.push({ name: "Write", file: full, args: { file_path: full, content: after } });
    } else if (before !== undefined && before !== "" && now !== null && now.split(before).length === 2) {
      if (offered.has("Edit")) out.push({ name: "Edit", file: full, args: { file_path: full, old_string: before, new_string: after } });
    }
  };
  const input = typeof req.rawInput === "object" && req.rawInput !== null ? (req.rawInput as Record<string, unknown>) : {};
  const diffs = (Array.isArray(req.content) ? (req.content as Array<Record<string, unknown>>) : []).filter((d) => d?.type === "diff" && typeof d.path === "string" && typeof d.newText === "string");
  for (const d of diffs) add(d.path as string, typeof d.oldText === "string" ? d.oldText : undefined, d.newText as string, false);
  if (diffs.length > 0) return out;
  const file = textOf(input, "file_path", "filePath", "filepath", "path");
  if (file === undefined) return [];
  const content = textOf(input, "content");
  const oldString = textOf(input, "old_string", "oldString");
  const newString = textOf(input, "new_string", "newString");
  if (content !== undefined) add(file, undefined, content, true);
  else if (oldString !== undefined && newString !== undefined && input.replaceAll !== true && input.replace_all !== true) add(file, oldString, newString, false);
  return out;
}

interface Brain {
  client: AcpClient;
  cwd: string;
  /** How many of the conversation's messages the agent has already been given. */
  sent: number;
  model: string | null;
  idle: NodeJS.Timeout | null;
  /** Thoughts and refusals of the step in progress, streamed to the user. */
  progress: Array<{ kind: "thought" | "note"; text: string }>;
  /** Characters of the reply received for the step in progress: the reply itself is parsed only at the end. */
  written: number;
  /** The names of Harness-Studio's tools offered in this step, and the file changes the agent asked to make itself (refused, then run by Harness-Studio). */
  offered: Set<string>;
  proposed: ProposedCommand[];
  wake: (() => void) | null;
  /** A step is in progress: it is never closed to make room for another. */
  busy: boolean;
}

/** How often a long reply says it is still arriving. */
let progressEveryMs = 10_000;
export function useAcpProgressInterval(ms: number): void {
  progressEveryMs = ms;
}

/** How an agent's ACP command is found (tests point it at a stand-in agent). */
let resolveCommand: (agentId: string) => Promise<{ file: string; args: string[]; shell: boolean }> = acpCommand;
export function useAcpCommand(fn: typeof resolveCommand): void {
  resolveCommand = fn;
}

/** Live sessions, one per Harness-Studio session and agent. */
const brains = new Map<string, Brain>();

function closeLater(key: string, brain: Brain): void {
  if (brain.idle !== null) clearTimeout(brain.idle);
  brain.idle = setTimeout(() => {
    brains.delete(key);
    void brain.client.close();
  }, IDLE_CLOSE_MS);
  brain.idle.unref();
}

/** Sessions started ahead of time, one per agent and folder, so a new chat's first step skips start-up. */
const spares = new Map<string, Promise<Brain | null>>();
let health: NodeJS.Timeout | null = null;

export async function closeAllBrains(): Promise<void> {
  if (health !== null) clearInterval(health);
  health = null;
  const all = [...brains.values(), ...(await Promise.all(spares.values())).filter((b): b is Brain => b !== null)];
  brains.clear();
  spares.clear();
  await Promise.all(all.map((b) => b.client.close().catch(() => undefined)));
}

/**
 * Called once Harness-Studio has proved its agents at startup: a ready session for every agent that is
 * connected over ACP, kept ready (a health check every minute starts a new one if it died).
 */
export function keepAgentsReady(agentIds: string[], cwd: string): void {
  for (const agentId of agentIds) warmSpare(agentId, cwd);
  if (health !== null) clearInterval(health);
  health = setInterval(() => {
    for (const agentId of agentIds) {
      void spares.get(agentId + "|" + cwd)?.then((b) => {
        if (b === null || !b.client.alive) {
          spares.delete(agentId + "|" + cwd);
          warmSpare(agentId, cwd);
        }
      });
    }
    // A chat's session whose agent died is dropped; its next step opens a new one.
    for (const [key, b] of brains) if (!b.client.alive) brains.delete(key);
  }, 60_000);
  health.unref();
}

/** What is live now, for the Router panel. */
export function liveSessions(): Array<{ agentId: string; cwd: string; kind: "chat" | "ready" }> {
  return [...brains.entries()].map(([key, b]) => ({ agentId: key.split("|")[1] ?? "?", cwd: b.cwd, kind: "chat" as const }));
}

function warmSpare(agentId: string, cwd: string): void {
  const key = agentId + "|" + cwd;
  if (spares.has(key)) return;
  spares.set(key, openBrain(agentId, cwd).catch(() => null));
}

async function brainFor(key: string, agentId: string, cwd: string): Promise<{ brain: Brain; fresh: boolean }> {
  const known = brains.get(key);
  if (known !== undefined && known.client.alive && known.cwd === cwd) return { brain: known, fresh: false };
  if (known !== undefined) {
    brains.delete(key);
    void known.client.close();
  }
  // A ready session for this agent and folder is taken, and another is made ready behind it.
  const spareKey = agentId + "|" + cwd;
  const spare = spares.get(spareKey);
  let brain: Brain | null = null;
  if (spare !== undefined) {
    spares.delete(spareKey);
    brain = await spare;
    if (brain !== null && !brain.client.alive) brain = null;
    warmSpare(agentId, cwd);
  }
  brain ??= await openBrain(agentId, cwd);
  // Too many live sessions: the one unused longest is closed.
  if (brains.size >= MAX_LIVE) {
    const oldest = [...brains].find(([, b]) => !b.busy)?.[0];
    if (oldest !== undefined) {
      const b = brains.get(oldest);
      brains.delete(oldest);
      void b?.client.close();
    }
  }
  brains.set(key, brain);
  return { brain, fresh: true };
}

async function openBrain(agentId: string, cwd: string): Promise<Brain> {
  const brain: Brain = { client: null as unknown as AcpClient, cwd, sent: 0, model: null, idle: null, progress: [], written: 0, offered: new Set(), proposed: [], wake: null, busy: false };
  const push = (p: { kind: "thought" | "note"; text: string }) => {
    brain.progress.push(p);
    brain.wake?.();
  };
  brain.client = new AcpClient(
    await resolveCommand(agentId),
    cwd,
    "read",
    (p) => {
      if (p.kind === "thought") push({ kind: "thought", text: p.text });
      else if (p.kind === "message") brain.written += p.text.length;
      // The client reports each of the agent's own tool requests it answered; refusals are shown.
      else if (p.kind === "tool" && p.text.startsWith("Refused: ")) push({ kind: "note", text: "Refused " + p.text.slice(9) + " (Harness-Studio runs every change itself)" });
    },
    // Reading and searching change nothing; everything else is Harness-Studio's job.
    async (req) => SAFE_KINDS.has(req.kind),
  );
  // A file change the agent tries with its own tool is refused like the rest, and what it wanted to change becomes Harness-Studio's
  // command: many models use their own tools whatever they are told.
  brain.client.onRefused = (req) => {
    const wanted = proposedCommands(req, brain.cwd, brain.offered);
    brain.proposed.push(...wanted);
    for (const w of wanted) push({ kind: "note", text: "Taken as Harness-Studio's own command: " + w.name + " " + w.file + " (it runs with Harness-Studio's permissions)" });
  };
  // One harness-owned directory per live session (its config, history files, TEMP), removed when the
  // session closes. The session itself is always `session/new` (acp.ts): Harness-Studio never loads,
  // resumes or lists a session the user made.
  const sandbox = createRunSandbox({ taskId: "acp", agentId });
  const close = brain.client.close.bind(brain.client);
  brain.client.close = async () => {
    try {
      await close();
    } finally {
      sandbox.dispose();
    }
  };
  try {
    await brain.client.start({ ...agentEnv(agentId, cwd), ...sandbox.env() });
  } catch (e) {
    void brain.client.close().catch(() => undefined);
    throw e;
  }
  // The brain's own mode where the agent lists it (OpenCode: the tools-off "vel-brain" agent from its lean
  // config, D-1). Plan mode is only the fallback: OpenCode's plan mode makes models answer "plan only,
  // approve and I'll apply it" instead of emitting <tool_call>s.
  // Their ordinary mode comes next: it asks before every change, and Harness-Studio refuses and runs the change itself. In plan mode some
  // (Antigravity) only ever answer with a plan to approve.
  if (!(await brain.client.setMode(OPENCODE_BRAIN_AGENT)) && !(await brain.client.setMode("default"))) await brain.client.setMode("plan");
  return brain;
}

/** The messages the agent hasn't seen yet, as text: Harness-Studio's tool results and the user's new words. */
function newPart(messages: CanonicalMessage[], from: number): string {
  const lines: string[] = [];
  for (const m of messages.slice(from)) {
    for (const b of m.blocks) {
      if (b.kind === "text" && b.text.trim() !== "" && m.role === "user") lines.push("USER: " + b.text.trim());
      else if (b.kind === "tool_use") lines.push("YOU: <tool_call>" + JSON.stringify({ name: b.toolName, arguments: b.input }) + "</tool_call>");
      else if (b.kind === "tool_result") {
        const text = b.content.map((c) => (c.kind === "text" ? c.text : "[" + c.kind + "]")).join("\n");
        let formatted = "RESULT (" + (b.isError ? "error" : "ok") + "): " + (text.length > LIVE_RESULT_MAX ? text.slice(0, LIVE_RESULT_MAX) + "\n[cut]" : text);
        if (b.isError && /not been Read this turn\. Use the Read tool first/i.test(text)) {
          const m = /Cannot edit ([^:]+):/i.exec(text);
          const file = m?.[1]?.trim() ?? "the file";
          formatted += "\n-> To recover, first Read the file with: <tool_call>{\"name\": \"Read\", \"arguments\": {\"file_path\": \"" + file + "\"}}</tool_call>\nThen inspect its contents and use Edit.";
        }
        lines.push(formatted);
      }
    }
  }
  return lines.join("\n\n") + "\n\nYour reply (commands for Harness-Studio, or the final answer):";
}

/**
 * One step through the live session. `sessionKey` ties it to Harness-Studio's session, so a new chat gets
 * a new agent session and a continued chat keeps its own.
 */
export async function* acpBrainStream(sessionKey: string, agentId: string, model: string | null, req: HarnessModelRequest, cwd: string, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
  const key = sessionKey + "|" + agentId;
  let brain: Brain;
  let fresh: boolean;
  try {
    ({ brain, fresh } = await brainFor(key, agentId, cwd));
  } catch (e) {
    yield { type: "error", error: { kind: "network", detail: "Could not start " + agentId + " over ACP: " + (e as Error).message } };
    return;
  }
  if (brain.idle !== null) clearTimeout(brain.idle);
  // A conversation that went back (compaction, /clear) or a first step: the whole picture again.
  const whole = fresh || brain.sent === 0 || brain.sent > req.messages.length;
  const text = whole ? textModePrompt(req, false, false, LIVE_INPUT_CHARS) : newPart(req.messages, brain.sent);
  if (model !== null && model !== brain.model) {
    if (await brain.client.setModel(model)) brain.model = model;
  }
  yield { type: "answered-by", appId: agentId, modelId: brain.client.currentModelId ?? model, transport: "CLI-ACP", modelSource: brain.client.currentModelId !== null ? "reported" : "requested" };
  brain.busy = true;
  brain.progress = [];
  brain.written = 0;
  brain.offered = new Set((req.tools ?? []).map((t) => t.name));
  brain.proposed = [];
  brain.client.takeOutput();
  let done = false;
  let failure: string | null = null;
  const prompt = brain.client.prompt(text, signal).then(
    (r) => {
      done = true;
      brain.busy = false;
      if (r.stopReason === "refusal") failure = "the agent refused the turn";
      brain.wake?.();
    },
    (e: unknown) => {
      done = true;
      brain.busy = false;
      failure = (e as Error).message;
      brain.wake?.();
    },
  );
  // Stream its thoughts and the refusals while it works. A long reply (whole files inside commands) can take minutes with no
  // thought at all: it says that it is arriving, only when more of it came, so a hung agent stays silent for the stall guard.
  let toldAt = Date.now();
  let toldChars = 0;
  while (!done) {
    await new Promise<void>((resolve) => {
      brain.wake = resolve;
      setTimeout(resolve, Math.min(2_000, progressEveryMs));
    });
    brain.wake = null;
    for (const p of brain.progress.splice(0)) yield { type: "thinking-delta", text: p.kind === "note" ? "\n" + p.text + "\n" : p.text };
    if (!done && brain.written > toldChars && Date.now() - toldAt >= progressEveryMs) {
      toldAt = Date.now();
      toldChars = brain.written;
      yield { type: "thinking-delta", text: "\n" + agentId + ": working, " + toldChars + " characters of output so far\n" };
    }
  }
  await prompt;
  for (const p of brain.progress.splice(0)) yield { type: "thinking-delta", text: p.kind === "note" ? "\n" + p.text + "\n" : p.text };
  if (signal.aborted) return;
  if (failure !== null) {
    brains.delete(key);
    // What the agent said before failing often holds the real cause (Hermes: "HTTP 402: Insufficient credits" arrives as a message, then a bare "Internal error").
    const saidBefore = brain.client.takeOutput().replace(/\s+/g, " ").trim().slice(0, 300);
    void brain.client.close();
    yield { type: "error", error: { kind: "network", detail: failure + (saidBefore !== "" ? " | " + saidBefore : "") } };
    return;
  }
  brain.sent = req.messages.length;
  closeLater(key, brain);
  // The agent's own retry notices ("⚠ API error (attempt 1): …") are status, not its answer.
  const raw = brain.client.takeOutput();
  const notices = raw.split("\n").filter((l) => /^\s*⚠\s*API error/i.test(l));
  if (notices.length > 0) yield { type: "thinking-delta", text: "\n" + notices.join("\n") + "\n" };
  const reply = raw.split("\n").filter((l) => !/^\s*⚠\s*API error/i.test(l)).join("\n");
  const parsed = parseStructured(reply) ?? parseReply(reply);
  const said = withoutWrapping(parsed.text);
  // The changes it asked to make itself, for files its own commands don't already name.
  const named = new Set(parsed.calls.map((c) => path.resolve(cwd, String((c.args as { file_path?: unknown } | null)?.file_path ?? ""))));
  // An agent that retries a refused change asks twice: the last whole write of a file counts, an identical edit once.
  const wanted = new Map(brain.proposed.splice(0).map((p) => [p.name === "Write" ? p.file : JSON.stringify(p.args), p]));
  const asked = [...parsed.calls, ...[...wanted.values()].filter((p) => !named.has(path.resolve(cwd, p.file))).map((p) => ({ name: p.name, args: p.args }))];
  // The instructions' own example, "..." in place of a value, and the same command twice never run.
  const calls = asked.filter((c, i) => !isExample(c) && asked.findIndex((o) => o.name === c.name && JSON.stringify(o.args) === JSON.stringify(c.args)) === i);
  if (said === "" && calls.length === 0) {
    yield { type: "error", error: { kind: "network", detail: "empty answer over ACP" } };
    return;
  }
  if (said !== "") yield { type: "text-delta", text: said };
  for (const call of calls) yield { type: "tool-call", id: "acp_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
  yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
}

/** Ends every live session of one chat or subagent. */
export async function closeBrainsOf(sessionKey: string): Promise<void> {
  await Promise.all([...brains.keys()].filter((k) => k.startsWith(sessionKey + "|")).map((k) => closeBrain(sessionKey, k.slice(sessionKey.length + 1))));
}

/** Ends one live session (a connection probe's, once it has answered). */
export async function closeBrain(sessionKey: string, agentId: string): Promise<void> {
  const key = sessionKey + "|" + agentId;
  const brain = brains.get(key);
  brains.delete(key);
  if (brain?.idle != null) clearTimeout(brain.idle);
  await brain?.client.close().catch(() => undefined);
}

