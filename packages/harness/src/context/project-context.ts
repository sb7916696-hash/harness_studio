/**
 * Per-project context: what the agent should still know about this folder tomorrow.
 *
 * A session's history is per session; compaction throws most of it away. What a later session
 * actually needs is small and durable: what this project is, the decisions taken and why, where
 * the work stands, what is still open. That record is kept here, in the global folder, keyed by
 * the project's path, so it survives a new session, a different model, and a fresh context.
 *
 * Nothing here is invented. Every field is filled from something real: the user's own last
 * request, the tools that actually ran, the todo list, the files that actually changed. When
 * nothing real is available the field is left out of the prompt, not guessed at.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CanonicalMessage } from "@harness-studio/shared";
import type { TodoItem } from "../sessions/sqlite-store.js";

export const CONTEXT_SCHEMA_VERSION = 1;

/** One decision the work rests on, with the reason it was taken. */
export interface ContextDecision {
  decision: string;
  why: string;
  at: number;
}

export interface ProjectContext {
  schemaVersion: number;
  /** The project this belongs to, so a copied file can be spotted. */
  workspace: string;
  /** What the project is, in the user's terms (set by the first substantive request). */
  objective: string;
  updatedAt: number;
  /** Newest last, capped: the most recent take precedence when two conflict. */
  decisions: ContextDecision[];
  /** Where work stands, from the todo list and the last turn. */
  workState: {
    completed: string[];
    inProgress: string[];
    pending: string[];
  };
  /** Things the code cannot tell you: gotchas, commands that work, dead ends already tried. */
  notes: string[];
  /** The last user request, so a new session starts with the thread it was on. */
  lastRequest: string;
  /** Files changed recently, most recent last. */
  touched: string[];
  /** Sessions that have contributed, newest last. */
  sessions: string[];
}

const MAX_DECISIONS = 40;
const MAX_NOTES = 60;
const MAX_TOUCHED = 40;
const MAX_SESSIONS = 20;
const MAX_OBJECTIVE = 400;
const MAX_REQUEST = 600;
const MAX_LIST_ITEM = 300;
const MAX_SECTION_CHARS = 2_400;
/** A note is not a transcript line: anything longer is a summary, not a note. */
const MAX_NOTE = 400;

/** The folder key for a project. Hashing the path keeps it safe for any name a user may pick. */
export function projectKey(workspace: string): string {
  return createHash("sha256").update(path.resolve(workspace).toLowerCase()).digest("hex").slice(0, 24);
}

export function projectContextFile(workspace: string, home = os.homedir()): string {
  return path.join(home, ".harness", "projects", projectKey(workspace), "CONTEXT.json");
}

function clean(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function unique(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const key = item.toLowerCase();
    if (item === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Keeps the newest `max` items, dropping the oldest. */
function cap<T>(list: T[], max: number): T[] {
  return list.length > max ? list.slice(list.length - max) : list;
}

export function emptyContext(workspace: string): ProjectContext {
  return {
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    workspace: path.resolve(workspace),
    objective: "",
    updatedAt: 0,
    decisions: [],
    workState: { completed: [], inProgress: [], pending: [] },
    notes: [],
    lastRequest: "",
    touched: [],
    sessions: [],
  };
}

/**
 * Reads the stored context. A file from another schema or another project is ignored rather than
 * half-understood: a wrong decision is worse than a missing one.
 */
export function readProjectContext(workspace: string, home = os.homedir()): ProjectContext {
  const file = projectContextFile(workspace, home);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return emptyContext(workspace);
  }
  if (typeof raw !== "object" || raw === null) return emptyContext(workspace);
  const doc = raw as Partial<ProjectContext>;
  if (doc.schemaVersion !== CONTEXT_SCHEMA_VERSION) return emptyContext(workspace);
  if (typeof doc.workspace !== "string" || path.resolve(doc.workspace).toLowerCase() !== path.resolve(workspace).toLowerCase()) {
    return emptyContext(workspace);
  }
  const strings = (v: unknown, max: number): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => clean(x, max)).filter((x) => x !== "") : [];
  const work = (doc.workState ?? {}) as Partial<ProjectContext["workState"]>;
  return {
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    workspace: path.resolve(workspace),
    objective: typeof doc.objective === "string" ? clean(doc.objective, MAX_OBJECTIVE) : "",
    updatedAt: typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt) ? doc.updatedAt : 0,
    decisions: Array.isArray(doc.decisions)
      ? cap(
          doc.decisions
            .filter((d): d is ContextDecision => typeof d === "object" && d !== null && typeof (d as ContextDecision).decision === "string")
            .map((d) => ({
              decision: clean(d.decision, MAX_LIST_ITEM),
              why: clean(typeof d.why === "string" ? d.why : "", MAX_LIST_ITEM),
              at: typeof d.at === "number" && Number.isFinite(d.at) ? d.at : 0,
            }))
            .filter((d) => d.decision !== ""),
          MAX_DECISIONS,
        )
      : [],
    workState: {
      completed: cap(strings(work.completed, MAX_LIST_ITEM), 30),
      inProgress: cap(strings(work.inProgress, MAX_LIST_ITEM), 10),
      pending: cap(strings(work.pending, MAX_LIST_ITEM), 30),
    },
    notes: cap(strings(doc.notes, MAX_NOTE), MAX_NOTES),
    lastRequest: typeof doc.lastRequest === "string" && !HARNESS_WORDS.test(doc.lastRequest) ? clean(doc.lastRequest, MAX_REQUEST) : "",
    touched: cap(strings(doc.touched, 400), MAX_TOUCHED),
    sessions: cap(strings(doc.sessions, 120), MAX_SESSIONS),
  };
}

/** Writes atomically, so a crash mid-write cannot leave a half file that reads as no context. */
export function writeProjectContext(ctx: ProjectContext, home = os.homedir()): void {
  const file = projectContextFile(ctx.workspace, home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  const body: ProjectContext = {
    ...ctx,
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    updatedAt: Date.now(),
    decisions: cap(ctx.decisions, MAX_DECISIONS),
    notes: cap(unique(ctx.notes.map((n) => clean(n, MAX_NOTE))), MAX_NOTES),
    touched: cap(unique(ctx.touched), MAX_TOUCHED),
    sessions: cap(unique(ctx.sessions), MAX_SESSIONS),
  };
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, file);
}

/** The user's text of a message, with no tool noise. */
function textOf(message: CanonicalMessage): string {
  return message.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n").trim();
}

/**
 * Which requests are worth remembering as the project's objective. "hi", "ok", "continue" and a
 * one-word acknowledgement say nothing about the project; a first request does.
 */
export function isSubstantive(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length < 12) return false;
  if (/^(hi|hello|hey|yo|ok|okay|yes|no|thanks|thank you|cool|nice|go on|continue|carry on)[\s!.,]*$/i.test(t)) return false;
  return t.split(" ").length >= 3;
}

/** Text the harness adds to the conversation in a user message (skills that fit, a hook's answer): not the user speaking. */
const HARNESS_WORDS = /^\s*<(?:harness_reminder|hook_feedback|hook_context)>/;

/** A request that asks for work, not a greeting or a question about the assistant: only such a one can say what the project is. */
function asksForWork(text: string): boolean {
  if (/^\W*(?:hi|hello|hey|yo)\b.{0,80}$/i.test(text) || /\b(?:what can you do|who are you|which (?:app|model) are you)\b/i.test(text)) return false;
  return /\b(?:build|creat|mak|writ|implement|add|fix|develop|design|refactor|migrat|set up|test|review|improv|chang|updat|port|deploy|convert)\w*/i.test(text);
}

/** The programs a command line runs, each as its first two words: "node --test tests/a.js" and "x && node --test" both run "node --test". */
const programsOf = (command: string): string[] => command.split(/&&|\|\||[;|]/).map((part) => part.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase()).filter((p) => p !== "");

/** Whether `later` ran what `failing` ends with (its last program is the one whose failure ended the line). */
export function sameProgram(failing: string, later: string): boolean {
  const last = programsOf(failing).at(-1);
  return later === failing || (last !== undefined && programsOf(later).includes(last));
}

/** A note that a command fails is out of date once that program ran without failing. */
function stillTrue(note: string, passed: string[]): boolean {
  const failing = /^`(.+)` fails: /.exec(note)?.[1];
  return failing === undefined || !passed.some((p) => sameProgram(failing, p));
}

/**
 * Folds one turn into the project record. Called after a turn finishes, with what really happened:
 * nothing here is derived from the model's own prose.
 */
export function recordTurn(
  existing: ProjectContext,
  turn: {
    request: string;
    decisions?: ContextDecision[];
    notes?: string[];
    /** Test and build commands whose last run in this turn passed. */
    passed?: string[];
    touched?: string[];
    todos?: TodoItem[];
    sessionId?: string;
  },
): ProjectContext {
  const next: ProjectContext = {
    ...existing,
    decisions: [...existing.decisions],
    notes: [...existing.notes],
    touched: [...existing.touched],
    sessions: [...existing.sessions],
    workState: { ...existing.workState },
  };
  const request = clean(turn.request, MAX_REQUEST);
  if (isSubstantive(request)) {
    // The first real request names the project; later ones correct it only when it is still vague.
    if (next.objective === "" || next.objective.length < 20 || (!asksForWork(next.objective) && asksForWork(request))) next.objective = clean(request, MAX_OBJECTIVE);
    next.lastRequest = request;
  } else if (request !== "" && next.objective === "" && turn.sessionId !== undefined) {
    // A session that opened with small talk still has a last request worth showing as context.
    next.lastRequest = request;
  }
  for (const d of turn.decisions ?? []) {
    const decision = clean(d.decision, MAX_LIST_ITEM);
    if (decision === "") continue;
    // The same decision twice is one decision; a reversal is a new entry that supersedes it.
    if (next.decisions.some((x) => x.decision.toLowerCase() === decision.toLowerCase())) continue;
    next.decisions.push({ decision, why: clean(d.why, MAX_LIST_ITEM), at: d.at });
  }
  next.notes = next.notes.filter((n) => stillTrue(n, turn.passed ?? []));
  for (const n of turn.notes ?? []) {
    const note = clean(n, MAX_NOTE);
    if (note !== "" && !next.notes.some((x) => x.toLowerCase() === note.toLowerCase())) next.notes.push(note);
  }
  const touched = (turn.touched ?? []).map((f) => f.trim()).filter((f) => f !== "");
  if (touched.length > 0) {
    // A file moved to the end: the list is ordered by recency, not by first sighting.
    next.touched = [...next.touched.filter((f) => !touched.includes(f)), ...touched];
  }
  if (turn.todos !== undefined) {
    const byStatus = (status: TodoItem["status"]): string[] => turn.todos!.filter((t) => t.status === status).map((t) => clean(t.content, MAX_LIST_ITEM));
    next.workState = { completed: byStatus("completed"), inProgress: byStatus("in_progress"), pending: byStatus("pending") };
  }
  if (turn.sessionId !== undefined && !next.sessions.includes(turn.sessionId)) next.sessions.push(turn.sessionId);
  return next;
}

/** The last request the user actually typed, from the history as sent. */
export function lastUserRequest(messages: CanonicalMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    const text = textOf(message);
    // A compaction summary and a tool result ride in user messages but are not the user speaking.
    if (text === "" || text.startsWith("[Context compaction summary") || HARNESS_WORDS.test(text)) continue;
    return text;
  }
  return "";
}

/** Cuts a section to a character budget at a line boundary, so a long list cannot crowd out the rest. */
function clampSection(header: string, lines: string[], budget = MAX_SECTION_CHARS): string | null {
  if (lines.length === 0) return null;
  const out: string[] = [];
  let used = header.length;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    out.push(line);
    used += line.length + 1;
  }
  if (out.length === 0) return null;
  if (out.length < lines.length) out.push("- … " + String(lines.length - out.length) + " more");
  return header + "\n" + out.join("\n");
}

/**
 * The prompt section for a new session in this project. Empty string when there is nothing real to
 * say, so a first-ever session is not padded with empty headings.
 */
export function projectContextSection(ctx: ProjectContext): string {
  const parts: string[] = [];
  const intro = "# Where this project stands\nCarried over from earlier sessions here. Treat it as your own record of what was decided and done — check the code before relying on a line, since files change.";
  if (ctx.objective !== "") parts.push("Objective: " + ctx.objective);
  if (ctx.lastRequest !== "" && ctx.lastRequest !== ctx.objective) parts.push("Last request: " + ctx.lastRequest);

  const decisionLines = [...ctx.decisions]
    .sort((a, b) => a.at - b.at)
    .slice(-15)
    .map((d) => "- " + d.decision + (d.why !== "" ? " — because " + d.why : ""));
  const decisions = clampSection("Decisions already made (do not reopen without a reason):", decisionLines);
  if (decisions !== null) parts.push(decisions);

  const { completed, inProgress, pending } = ctx.workState;
  const work: string[] = [];
  for (const item of inProgress) work.push("- [in progress] " + item);
  for (const item of pending) work.push("- [pending] " + item);
  // Completed work is the bulk of any list and the least useful: keep the tail.
  for (const item of completed.slice(-8)) work.push("- [done] " + item);
  if (completed.length > 8) work.unshift("- (" + String(completed.length - 8) + " earlier items done)");
  const workSection = clampSection("Work so far:", work);
  if (workSection !== null) parts.push(workSection);

  const notes = clampSection("Notes on this project:", ctx.notes.slice(-15).map((n) => "- " + n));
  if (notes !== null) parts.push(notes);

  if (ctx.touched.length > 0) {
    parts.push("Recently touched: " + ctx.touched.slice(-10).join(", "));
  }
  if (parts.length === 0) return "";
  return intro + "\n\n" + parts.join("\n\n");
}
