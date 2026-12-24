/**
 * Team tool: several subagents in one call. Unlike Task (one child, one report),
 * a team runs N members with their own subagent type, prompt and model, and
 * returns every report together. Members run concurrently by default (bounded by
 * `maxConcurrent`), each in an isolated child loop from the Task runner, so one
 * failing teammate cannot abort the others.
 */
import { z } from "zod";
import { defineTool, errorOut, type BuiltinTool, type ToolContext } from "./registry.js";
import type { ChildRunner, ChildRunResult } from "./task.js";

const Member = z.object({
  subagentType: z.string().min(1).max(128),
  description: z.string().min(1).max(256),
  prompt: z.string().min(1).max(100_000),
  model: z.string().max(256).optional(),
});

const TeamInput = z.object({
  members: z.array(Member).min(2).max(8),
  /** Parallel is the point of a team; sequential is kept for providers with tight rate limits. */
  mode: z.enum(["parallel", "sequential"]).optional(),
  /** How many members may run at once (parallel mode only). */
  maxConcurrent: z.number().int().min(1).max(8).optional(),
});

type TeamInputT = z.infer<typeof TeamInput>;

const REPORT_LIMIT = 6_000;

/** Runs `worker` over `items` with at most `limit` in flight, preserving order. */
async function pool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  });
  await Promise.all(runners);
  return results;
}

function reportBlock(index: number, member: TeamInputT["members"][number], result: ChildRunResult): string {
  const heading = "## " + (index + 1) + ". " + member.description + " — " + member.subagentType;
  let text = result.text.trim();
  if (text.length === 0) text = "(no report)";
  if (text.length > REPORT_LIMIT) text = text.slice(0, REPORT_LIMIT) + "\n\n[report truncated at " + REPORT_LIMIT + " chars]";
  const notes: string[] = [];
  if (result.error !== undefined) notes.push("error: " + result.error);
  if (result.aborted) notes.push("aborted");
  notes.push(result.turnsUsed + " turn(s)");
  return heading + "\n" + text + "\n\n_" + notes.join(" · ") + "_";
}

export function teamTool(getDefs: () => Array<{ name: string }>): BuiltinTool {
  return defineTool({
    name: "Team",
    description:
      "Run several subagents at once and collect every report. Use it when a request splits into independent pieces " +
      "(research these five areas, review these modules, try these approaches). Each member gets its own context, " +
      "tools and optional model, so they do not see each other's work: give each one a complete, self-contained prompt. " +
      "Members run in parallel by default. Available agent types: " + getDefs().map((d) => d.name).join(", ") + ".",
    isReadOnly: false,
    parameters: TeamInput,
    async execute(input, ctx: ToolContext) {
      const a = TeamInput.parse(input);
      const runner = (ctx.extra as { runChild?: ChildRunner } | undefined)?.runChild;
      if (runner === undefined) {
        return errorOut("Team tool is unavailable: no subagent runner is wired in this run.");
      }
      const parentToolCallId = typeof (ctx.extra as { toolCallId?: unknown } | undefined)?.toolCallId === "string"
        ? (ctx.extra as { toolCallId: string }).toolCallId
        : "unknown";
      const runOne = async (member: TeamInputT["members"][number], index: number): Promise<ChildRunResult> => {
        try {
          return await runner.run(
            {
              subagentType: member.subagentType,
              description: member.description,
              prompt: member.prompt,
              ...(member.model !== undefined ? { model: member.model } : {}),
              // Distinct namespace per member: two "general" teammates must not share checkpoints.
              tag: String(index),
            },
            parentToolCallId,
            ctx.signal,
          );
        } catch (e) {
          return { text: "", turnsUsed: 0, aborted: false, error: (e as Error).message };
        }
      };
      const results = a.mode === "sequential"
        ? await (async () => {
            const out: ChildRunResult[] = [];
            for (let i = 0; i < a.members.length; i++) out.push(await runOne(a.members[i] as TeamInputT["members"][number], i));
            return out;
          })()
        : await pool(a.members, a.maxConcurrent ?? 4, runOne);
      const failed = results.filter((r) => r.error !== undefined && r.text.trim() === "").length;
      const text =
        "Team finished: " + a.members.length + " member(s)" + (failed > 0 ? ", " + failed + " with no report" : "") + ".\n\n" +
        results.map((r, i) => reportBlock(i, a.members[i] as TeamInputT["members"][number], r)).join("\n\n");
      return {
        text,
        isError: failed === a.members.length,
        meta: {
          team: a.members.map((m) => m.subagentType),
          mode: a.mode ?? "parallel",
          turnsUsed: results.reduce((sum, r) => sum + r.turnsUsed, 0),
          failed,
        },
      };
    },
  });
}
