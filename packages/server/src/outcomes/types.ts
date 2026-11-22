/** The outcome ledger's record shapes (one line of outcomes.jsonl each). */
import { z } from "zod";

export const LEVELS = ["easy", "medium", "hard"] as const;
export type Level = (typeof LEVELS)[number];
export const ERROR_CLASSES = ["none", "quota", "auth", "busy", "timeout", "network", "no-way-in", "bad-output", "denied", "exit", "verify-failed", "other"] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];
export const INTENTS = ["fix", "implement", "refactor", "test", "explain", "docs", "review", "search", "ops", "other"] as const;
export type Intent = (typeof INTENTS)[number];

/** What a caller (the router, or POST /api/outcomes) gives; the ledger adds id, at and outcome. */
export const OutcomeInputSchema = z.object({
  app: z.string().min(1).max(120),
  model: z.string().min(1).max(200),
  /** How the app was reached: acp, headless, worker, direct... */
  via: z.string().min(1).max(40).default("unknown"),
  intent: z.enum(INTENTS).default("other"),
  level: z.enum(LEVELS),
  /** The harness's own verification verdict, not the model's claim. */
  result: z.enum(["pass", "fail"]),
  errorClass: z.enum(ERROR_CLASSES).optional(),
  durationMs: z.number().int().min(0).max(24 * 3_600_000).default(0),
  /** Epoch ms; the ledger's clock when absent. */
  at: z.number().int().positive().optional(),
  /** A short non-reversible hash of the prompt, for grouping repeats in training data. Never the prompt. */
  promptHash: z.string().max(64).optional(),
  /**
   * Whether the harness checked the result itself: true = a verification run decided it, false = nothing could check it
   * (an unverified pass). Absent on rows from before verification existed.
   */
  verified: z.boolean().optional(),
});
export type OutcomeInput = z.input<typeof OutcomeInputSchema>;

export interface Outcome {
  id: string;
  at: number;
  app: string;
  model: string;
  via: string;
  intent: Intent;
  level: Level;
  result: "pass" | "fail";
  /** +1 for a pass, -1 for a fail. */
  outcome: 1 | -1;
  errorClass: ErrorClass;
  durationMs: number;
  promptHash?: string;
  verified?: boolean;
}

export interface ReliabilityRow {
  app: string;
  model: string;
  intent: Intent;
  level: Level;
  /** Raw counts, no decay. */
  passes: number;
  fails: number;
  /** Decayed evidence weight actually behind the score. */
  effectiveN: number;
  /** Smoothed pass rate 0..1 (backs off to the model's other intents/levels, then the app, then 0.5). */
  score: number;
  /** effectiveN / (effectiveN + smoothing): 0 = pure prior, 1 = all evidence. */
  confidence: number;
  lastAt: number;
}
