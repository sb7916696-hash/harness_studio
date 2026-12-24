/**
 * Reading the durable facts out of a finished turn.
 *
 * Everything here comes from the record: the tools that ran and their results, the files they
 * changed, the tests they ran. Nothing is taken from what the model said about itself, because that
 * is exactly the part that can be wrong.
 */
import type { CanonicalMessage, ToolResultBlock, ToolUseBlock } from "@harness-studio/shared";
import type { TodoItem } from "../sessions/sqlite-store.js";
import { isSubstantive, lastUserRequest, sameProgram } from "./project-context.js";

const MUTATING_FILE = new Set(["Write", "Edit", "NotebookEdit", "MultiEdit"]);
const COMMAND_TEST = /\b(?:test|tests|vitest|jest|pytest|mocha|phpunit|rspec)\b|\b(?:npm|pnpm|yarn|bun) (?:run )?(?:test|build|lint|typecheck)\b|\bcargo (?:test|build|check)\b|\bgo (?:test|build|vet)\b|\btsc\b|\beslint\b|\bruff\b|\bmypy\b/i;

export interface TurnFacts {
  /** The user's request this turn answered, when it was substantive. */
  request: string;
  /** Files this turn changed, successfully. */
  touched: string[];
  /** Commands that were run and their outcome, so a later session does not repeat a dead end. */
  commands: Array<{ command: string; failed: boolean; errorText?: string }>;
  /** Tool calls that failed, which is where the useful gotchas come from. */
  failures: Array<{ tool: string; errorText: string }>;
}

const textOfResult = (r: ToolResultBlock): string =>
  r.content.flatMap((c) => (c.kind === "text" ? [c.text] : [])).join("\n").trim();

/** `m` is the history as it was sent; `todos` is what TodoWrite last wrote, if anything. */
export function readTurnFacts(messages: CanonicalMessage[]): TurnFacts {
  const results = new Map<string, ToolResultBlock>();
  for (const m of messages) for (const b of m.blocks) if (b.kind === "tool_result") results.set(b.toolUseId, b);
  const calls = messages.flatMap((m) => m.blocks.filter((b): b is ToolUseBlock => b.kind === "tool_use"));

  const touched: string[] = [];
  const commands: TurnFacts["commands"] = [];
  const failures: TurnFacts["failures"] = [];
  for (const call of calls) {
    const result = results.get(call.toolUseId);
    const args = (call.input ?? {}) as Record<string, unknown>;
    const failed = result === undefined || result.isError === true;
    if (MUTATING_FILE.has(call.toolName) && !failed) {
      const file = String(args.file_path ?? args.notebook_path ?? args.path ?? "");
      if (file !== "" && !touched.includes(file)) touched.push(file);
    }
    if (call.toolName === "Bash" || call.toolName === "Shell") {
      const command = String(args.command ?? "").trim();
      if (command !== "" && COMMAND_TEST.test(command) && result !== undefined) {
        commands.push({
          command: command.slice(0, 160),
          failed,
          ...(failed ? { errorText: textOfResult(result).slice(0, 300) } : {}),
        });
      }
    }
    if (failed && result !== undefined) {
      const errorText = textOfResult(result).slice(0, 240);
      if (errorText !== "") failures.push({ tool: call.toolName, errorText });
    }
  }
  return { request: lastUserRequest(messages), touched, commands, failures };
}

/** Test and build commands that passed the last time they ran in this turn. */
export function passedCommands(facts: TurnFacts): string[] {
  const last = new Map(facts.commands.map((c) => [c.command, c.failed]));
  return [...last].filter(([, failed]) => !failed).map(([command]) => command);
}

/**
 * The notes worth keeping from a turn: the dead ends and the confirmed commands. A note is only
 * written when it would save the next session real time, and never when it merely restates success.
 */
export function notesFromTurn(facts: TurnFacts, limit = 3): string[] {
  const notes: string[] = [];
  for (const [i, c] of facts.commands.entries()) {
    if (c.failed && facts.commands.slice(i + 1).some((later) => !later.failed && sameProgram(c.command, later.command))) continue; // put right since
    if (c.failed && c.errorText !== undefined && c.errorText !== "") {
      // The line that names the failure says what went wrong; a test runner prints its headings first.
      const lines = c.errorText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
      const firstLine = lines.find((l) => /error|fail|cannot|not found|\u2716|\bnot ok\b|exception/i.test(l)) ?? lines[0] ?? "";
      if (firstLine !== "") notes.push("`" + c.command + "` fails: " + firstLine.slice(0, 180));
    }
  }
  // A tool that kept failing on the same thing is a real gotcha; one transient failure is not.
  const counts = new Map<string, { tool: string; text: string; n: number }>();
  for (const f of facts.failures) {
    const key = (f.tool + "|" + f.errorText.slice(0, 80)).toLowerCase();
    const seen = counts.get(key);
    if (seen !== undefined) seen.n += 1;
    else counts.set(key, { tool: f.tool, text: f.errorText, n: 1 });
  }
  for (const entry of counts.values()) {
    if (entry.n < 2) continue;
    const firstLine = entry.text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
    if (firstLine !== "") notes.push(entry.tool + " keeps failing: " + firstLine.slice(0, 180));
  }
  return notes.slice(0, limit);
}

/** The todo list as the project record wants it (only when it says something). */
export function planFromTodos(todos: TodoItem[] | undefined): TodoItem[] | undefined {
  if (todos === undefined || todos.length === 0) return undefined;
  return todos;
}

/**
 * A decision from a plan the user accepted: Claude Code's plan mode ends with the user agreeing to
 * a written plan, and that agreement is a real decision, not a guess. Kept short so the record stays
 * readable.
 */
export function decisionFromPlan(planText: string, now = Date.now()): { decision: string; why: string; at: number } | null {
  const first = planText.split(/\r?\n/).map((l) => l.replace(/^[#>*\-\s]+/, "").trim()).find((l) => l.length > 8);
  if (first === undefined) return null;
  return { decision: first.slice(0, 200), why: "the user approved this plan", at: now };
}

export { isSubstantive };
