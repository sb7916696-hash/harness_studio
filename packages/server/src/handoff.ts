/**
 * The handoff envelope: what every model or agent given part of a task receives, in the
 * same shape whichever app it is, and the result it is asked to end with, checked against
 * a schema before anything trusts it.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export interface HandoffEnvelope {
  goal: string;
  role: string;
  workspace: string;
  stack: string | null;
  plan: string | null;
  constraints: string[];
  thinking: string | undefined;
  acceptance: string[];
}

export function renderEnvelope(e: HandoffEnvelope): string {
  return [
    "# Task (" + e.role + ")",
    e.goal,
    "",
    "## Context",
    "- Workspace: " + e.workspace + " (work inside it)",
    ...(e.stack !== null ? ["- Project stack: " + e.stack] : []),
    ...(e.thinking !== undefined ? ["- Thinking level: " + e.thinking] : []),
    ...(e.plan !== null ? ["", "## Plan to follow", e.plan] : []),
    ...(e.constraints.length > 0 ? ["", "## Constraints", ...e.constraints.map((c) => "- " + c)] : []),
    ...(e.acceptance.length > 0 ? ["", "## Done when", ...e.acceptance.map((c) => "- " + c)] : []),
    "",
    "## How to reply",
    "Do the work, then end your reply with one JSON block like this, filled in:",
    "```json",
    '{"status": "done", "summary": "what you did", "files_changed": ["path"], "tests": "what you ran and whether it passed, or none", "notes": "anything the main agent should know"}',
    "```",
    'Use "status": "partial" or "failed" if that is the truth.',
  ].join("\n");
}

export const HandoffResultSchema = z.object({
  status: z.enum(["done", "partial", "failed"]),
  summary: z.string(),
  files_changed: z.array(z.string()).default([]),
  tests: z.string().default("none"),
  notes: z.string().default(""),
});
export type HandoffResult = z.infer<typeof HandoffResultSchema>;

/** The last JSON block in a reply, if it matches the schema. */
export function parseHandoffResult(text: string): HandoffResult | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  const bare = /\{[^{}]*"status"[^{}]*\}/.exec(text)?.[0];
  for (const candidate of [...blocks.reverse(), ...(bare !== undefined ? [bare] : [])]) {
    try {
      const parsed = HandoffResultSchema.safeParse(JSON.parse(candidate));
      if (parsed.success) return parsed.data;
    } catch { /* not JSON */ }
  }
  return null;
}

/** What the main agent reads back: the checked result first, then the agent's own words. */
export function reportFor(agent: string, text: string, changed: string[]): string {
  const result = parseHandoffResult(text);
  const lines = result === null
    ? [agent + " didn't end with the result block, so its reply is passed on as it is."]
    : [agent + " reports: " + result.status + ". " + result.summary, "Tests: " + result.tests, ...(result.notes !== "" ? ["Notes: " + result.notes] : [])];
  if (changed.length > 0) lines.push("Files that actually changed: " + changed.join(", "));
  else lines.push("No files in the workspace changed.");
  if (result !== null && result.files_changed.some((f) => !changed.some((c) => c.endsWith(f.replace(/\\/g, "/").replace(/^\.\//, ""))))) {
    lines.push("Careful: it says it changed files that didn't change.");
  }
  return lines.join("\n") + "\n\n---\n\n" + text.slice(-12_000);
}

const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", ".harness", ".next", ".venv", "__pycache__"]);

/** Size and time of every file, to see what an outside agent changed. Capped for huge trees. */
export function snapshotFiles(root: string, limit = 20_000): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    if (out.size >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= limit) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(full);
      } else {
        try {
          const st = fs.statSync(full);
          out.set(path.relative(root, full).replace(/\\/g, "/"), st.size + ":" + st.mtimeMs);
        } catch { /* gone */ }
      }
    }
  };
  walk(root);
  return out;
}

export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [file, sig] of after) if (before.get(file) !== sig) changed.push(file);
  for (const file of before.keys()) if (!after.has(file)) changed.push(file + " (deleted)");
  return changed.sort();
}

/** Commands and edits worth a second opinion before they run. */
const DESTRUCTIVE = /\brm\s+-[a-z]*r[a-z]*f?|\brm\s+-[a-z]*f[a-z]*r|\brmdir\s+\/s|\bdel\s+\/[sq]|\bRemove-Item\b.*-Recurse|\bgit\s+(?:push\s+(?:-f|--force)|reset\s+--hard|clean\s+-[a-z]*f)|\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\s+TABLE\b|\bmkfs\b|\bformat\s+[a-z]:|\bdd\s+if=|\bchmod\s+-R\s+777|\bcurl\b[^|]*\|\s*(?:ba)?sh\b/i;

export function riskOf(toolName: string, input: unknown, gate: "off" | "destructive" | "edits"): string | null {
  if (gate === "off") return null;
  const args = (input ?? {}) as { command?: unknown; content?: unknown; old_string?: unknown; new_string?: unknown; file_path?: unknown };
  if (toolName === "Bash" && typeof args.command === "string" && DESTRUCTIVE.test(args.command)) return "a destructive command: " + args.command;
  const size = (typeof args.content === "string" ? args.content.split("\n").length : 0) + (typeof args.new_string === "string" ? args.new_string.split("\n").length : 0);
  if ((toolName === "Write" || toolName === "Edit") && size > 300) return "a large edit (" + size + " lines) to " + String(args.file_path);
  if (gate === "edits" && ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"].includes(toolName)) return toolName + " " + JSON.stringify(input).slice(0, 300);
  return null;
}
