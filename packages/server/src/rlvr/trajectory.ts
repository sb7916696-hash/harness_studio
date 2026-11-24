/**
 * Trajectory records for RLVR: one JSON line per attempt, append-only, under a caller-supplied data dir.
 *
 * Privacy: the prompt is stored only as a hash unless the caller opts in with `storePrompts`; every string is passed through the
 * vault redactor and the inventory secret-shape scrubber before it is written. The recorder refuses a directory inside a git
 * repository (training data and prompts must never end up in a commit).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { globalRedactor } from "../vault/redactor.js";
import { scrubString } from "../inventory/redact.js";

export const TRAJECTORY_SCHEMA_VERSION = 1;

const short = (n: number) => z.string().max(n);

export const ActionSchema = z.object({
  kind: z.enum(["route", "tool_call", "edit", "command", "message", "verify"]),
  name: short(120),
  /** Tool arguments parsed against the tool schema (tool_call only). */
  argsValid: z.boolean().optional(),
  ok: z.boolean().optional(),
  at: z.number().int().positive().optional(),
  /** A short redacted summary, never full file contents or command output. */
  summary: short(400).optional(),
});

export const DecisionSchema = z.object({
  app: short(120),
  model: short(200).nullable().default(null),
  effort: short(40).nullable().default(null),
  level: short(20),
  via: short(40).default("unknown"),
  intent: short(20).default("other"),
  connection: short(80).optional(),
  brain: z.object({
    backend: short(40).optional(),
    /** The brain's stated confidence 0..1 in its decision, when it gave one. */
    confidence: z.number().min(0).max(1).optional(),
    signal: short(200).optional(),
  }).optional(),
  fallbackReason: short(300).optional(),
  fallbacks: z.array(z.object({ from: short(200), to: short(200).nullable(), reason: short(300) })).default([]),
});

export const VerificationSchema = z.object({
  status: z.enum(["pass", "fail", "unverified", "not-applicable"]),
  source: z.enum(["harness", "model", "none"]),
  ran: z.boolean(),
  command: short(300).nullable().default(null),
  testsModified: z.boolean().default(false),
  protectedViolations: z.array(short(300)).default([]),
  errored: z.boolean().default(false),
  /** Failure class for a non-pass (outcomes ErrorClass), when known. */
  errorClass: short(30).optional(),
  detail: short(400).optional(),
});

export const RewardRecordSchema = z.object({
  components: z.object({
    outcome: z.number(), tool: z.number().nullable(), schema: z.number().nullable(), routing: z.number().nullable(),
    latency: z.number(), quota: z.number(), fallback: z.number(), repair: z.number(),
  }),
  total: z.number(),
  unguardedTotal: z.number(),
  guard: z.object({ tripped: z.boolean(), reasons: z.array(z.string()) }),
});

export const TrajectorySchema = z.object({
  schema: z.literal(TRAJECTORY_SCHEMA_VERSION).default(TRAJECTORY_SCHEMA_VERSION),
  trajectoryId: z.string().min(1).max(64),
  taskId: z.string().min(1).max(80),
  attemptId: z.string().min(1).max(80),
  /** Same prompt => same hash; the key GRPO groups are built on. */
  promptHash: z.string().min(1).max(64),
  /** Redacted prompt text; present only when the recorder was opened with storePrompts. */
  promptText: z.string().max(20_000).optional(),
  /** train: may be trained on; heldout: evaluation only, never exported for training. */
  split: z.enum(["train", "heldout"]).default("train"),
  decision: DecisionSchema,
  actions: z.array(ActionSchema).max(500).default([]),
  verification: VerificationSchema,
  reward: RewardRecordSchema,
  usage: z.object({
    durationMs: z.number().int().min(0).default(0),
    repairRounds: z.number().int().min(0).default(0),
    quotaFraction: z.number().min(0).max(1).optional(),
    inputTokens: z.number().int().min(0).optional(),
    outputTokens: z.number().int().min(0).optional(),
  }).default({ durationMs: 0, repairRounds: 0 }),
  startedAt: z.number().int().positive(),
  endedAt: z.number().int().positive(),
});
export type Trajectory = z.infer<typeof TrajectorySchema>;
export type TrajectoryInput = z.input<typeof TrajectorySchema>;

/** Deep copy with every string passed through the vault redactor and the secret-shape scrubber. */
export function redactTrajectory<T>(value: T): T {
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return scrubString(globalRedactor.redact(v));
    if (depth > 12 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x, depth + 1);
    return out;
  };
  return walk(value, 0) as T;
}

/** True when `dir` or any parent holds a `.git` entry. */
export function insideGitRepo(dir: string): boolean {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, ".git"))) return true;
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

export interface RecorderOptions {
  storePrompts?: boolean;
  /** Tests only: allow a directory inside a git repository. */
  allowInsideRepo?: boolean;
}

export const trajectoryFile = (dataDir: string): string => path.join(dataDir, "rlvr", "trajectories.jsonl");

export class TrajectoryRecorder {
  readonly file: string;
  private readonly storePrompts: boolean;

  constructor(dataDir: string, opts: RecorderOptions = {}) {
    if (opts.allowInsideRepo !== true && insideGitRepo(dataDir)) throw new Error("rlvr: refusing to record trajectories inside a git repository: " + dataDir);
    this.file = trajectoryFile(dataDir);
    this.storePrompts = opts.storePrompts === true;
  }

  /** Validates, redacts and appends one trajectory. Throws a ZodError on bad input. Never rewrites earlier lines. */
  record(input: TrajectoryInput): Trajectory {
    const t = TrajectorySchema.parse(input);
    if (!this.storePrompts) delete t.promptText;
    const clean = redactTrajectory(t);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // A torn last line (write cut short) must not swallow this record: start on a fresh line when the file does not end in one.
    let prefix = "";
    try {
      const fd = fs.openSync(this.file, "r");
      try {
        const size = fs.fstatSync(fd).size;
        if (size > 0) {
          const b = Buffer.alloc(1);
          fs.readSync(fd, b, 0, 1, size - 1);
          if (b[0] !== 0x0a) prefix = "\n";
        }
      } finally { fs.closeSync(fd); }
    } catch { /* no file yet */ }
    fs.appendFileSync(this.file, prefix + JSON.stringify(clean) + "\n", { flag: "a" });
    return clean;
  }

  read(): Trajectory[] {
    return readTrajectories(this.file);
  }
}

/** Read-only: valid lines only; torn, corrupt or schema-invalid lines are skipped. A missing file is an empty list. */
export function readTrajectories(file: string): Trajectory[] {
  let text = "";
  try { text = fs.readFileSync(file, "utf-8"); } catch { return []; }
  const out: Trajectory[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const r = TrajectorySchema.safeParse(JSON.parse(line));
      if (r.success) out.push(r.data);
    } catch { /* skip */ }
  }
  return out;
}

export const newTrajectoryId = (): string => "trj_" + crypto.randomBytes(6).toString("hex");
