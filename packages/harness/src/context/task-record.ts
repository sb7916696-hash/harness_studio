/**
 * The facts of a task that must outlive every compaction and every change of model: what the user asked for, which files were changed,
 * how the tests went, what went wrong. Read from the messages themselves (tool calls and their results), never from a model's words.
 *
 * A compaction summary ends with this record. The next compaction reads it back and adds to it, so a long task keeps its beginning; a
 * handoff to another model reads it too, because by then the messages it came from are gone.
 */
import type { CanonicalMessage, ToolResultBlock } from "@harness-studio/shared";

export interface TaskRecord {
  /** The user's own messages, oldest first. */
  requests: string[];
  /** Changed file → what happened to it last. */
  files: Map<string, "written" | "edited">;
  tests: string[];
  errors: string[];
}

const MOST = { requests: 15, files: 80, tests: 8, errors: 6 };
const HEAD = { requests: "## Requests from the user", files: "## Files changed so far", tests: "## Test and build runs", errors: "## Errors met" } as const;

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const TEST_COMMAND = /\b(test|tests|vitest|jest|pytest|mocha|phpunit|rspec|tsc|eslint|ruff|mypy)\b|\b(npm|pnpm|yarn|bun|cargo|go) (run )?(test|build|lint|check|vet)\b/i;

export const emptyRecord = (): TaskRecord => ({ requests: [], files: new Map(), tests: [], errors: [] });

const oneLine = (text: string, most: number): string => { const t = text.replace(/\s+/g, " ").trim(); return t.length > most ? t.slice(0, most).trimEnd() + " [...]" : t; };

/** A user message without what the harness and hooks put in: "" when nothing of it is the user's. */
export function userWords(m: CanonicalMessage): string {
  if (m.role !== "user" || m.blocks.some((b) => b.kind === "tool_result")) return "";
  const text = m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n")
    .replace(/<(harness_reminder|hook_feedback|hook_context)>[\s\S]*?<\/\1>/g, "").trim();
  return text.startsWith("Note from Harness-Studio: ") || text.startsWith("[Context compaction summary") ? "" : text;
}

export function recordOf(messages: CanonicalMessage[]): TaskRecord {
  const r = emptyRecord();
  const results = new Map<string, ToolResultBlock>();
  for (const m of messages) for (const b of m.blocks) if (b.kind === "tool_result") results.set(b.toolUseId, b);
  for (const m of messages) {
    const words = userWords(m);
    if (words !== "") r.requests.push(oneLine(words, 300));
    for (const b of m.blocks) {
      if (b.kind !== "tool_use") continue;
      const result = results.get(b.toolUseId);
      const failed = result === undefined || result.isError === true;
      const args = (b.input ?? {}) as Record<string, unknown>;
      const said = result === undefined ? "" : result.content.flatMap((c) => (c.kind === "text" ? [c.text] : [])).join(" ");
      if (FILE_TOOLS.has(b.toolName) && !failed) {
        const file = String(args.file_path ?? args.notebook_path ?? args.path ?? "");
        if (file !== "") { r.files.delete(file); r.files.set(file, b.toolName === "Write" ? "written" : "edited"); }
      }
      const command = b.toolName === "Bash" ? String(args.command ?? "") : "";
      if (command !== "" && result !== undefined && TEST_COMMAND.test(command)) r.tests.push((failed ? "failed: " : "passed: ") + oneLine(command, 160) + (failed ? " (" + oneLine(said.slice(-400), 200) + ")" : ""));
      else if (result?.isError === true) r.errors.push(b.toolName + ": " + oneLine(said, 200));
    }
  }
  return r;
}

/** Reads the record back out of a summary written by renderRecord. */
export function readRecord(summary: string): TaskRecord {
  const list = (head: string): string[] => {
    const at = summary.lastIndexOf(head + "\n");
    if (at < 0) return [];
    const rest = summary.slice(at + head.length + 1);
    const end = rest.search(/\n## /);
    return (end < 0 ? rest : rest.slice(0, end)).split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()).filter((l) => l !== "");
  };
  const r = emptyRecord();
  r.requests = list(HEAD.requests);
  r.tests = list(HEAD.tests);
  r.errors = list(HEAD.errors);
  for (const l of list(HEAD.files)) {
    const m = /^(.*) \((written|edited)\)$/.exec(l);
    if (m !== null) r.files.set(m[1]!, m[2] as "written" | "edited");
  }
  return r;
}

export function mergeRecords(earlier: TaskRecord, later: TaskRecord): TaskRecord {
  const files = new Map(earlier.files);
  for (const [f, how] of later.files) { files.delete(f); files.set(f, how); }
  const join = (a: string[], b: string[]): string[] => [...a, ...b].filter((x, i, all) => all.indexOf(x) === i);
  // Of a command that ran more than once only the last outcome is true now.
  const commandOf = (t: string): string => t.replace(/^(passed|failed): /, "").replace(/ \(.*$/s, "");
  const tests = [...earlier.tests, ...later.tests];
  return { requests: join(earlier.requests, later.requests), files, tests: tests.filter((t, i) => !tests.slice(i + 1).some((u) => commandOf(u) === commandOf(t))), errors: join(earlier.errors, later.errors) };
}

export function renderRecord(r: TaskRecord): string {
  const part = (head: string, items: string[]): string[] => (items.length === 0 ? [] : [head + "\n" + items.map((i) => "- " + i).join("\n")]);
  // The first request says what the task is; of the rest the newest count.
  const asked = r.requests.length <= MOST.requests ? r.requests : [r.requests[0]!, ...r.requests.slice(-(MOST.requests - 1))];
  return [
    ...part(HEAD.requests, asked),
    ...part(HEAD.files, [...r.files].slice(-MOST.files).map(([f, how]) => f + " (" + how + ")")),
    ...part(HEAD.tests, r.tests.slice(-MOST.tests)),
    ...part(HEAD.errors, r.errors.slice(-MOST.errors)),
  ].join("\n\n");
}
