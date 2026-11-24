/**
 * Training exports from verified trajectories.
 *  - GRPO-style groups: several attempts at the same prompt with group-relative advantages.
 *  - RFT set: only verified-pass attempts (rejection-sampling fine-tuning / expert iteration).
 * Held-out trajectories (split === "heldout") are never exported. Output is JSONL for a later training run; nothing here trains.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Trajectory } from "./trajectory.js";

export interface GroupSample {
  trajectoryId: string;
  attemptId: string;
  reward: number;
  advantage: number;
  decision: Trajectory["decision"];
  actions: Trajectory["actions"];
  verified: boolean;
}

export interface Group {
  promptHash: string;
  promptText?: string;
  size: number;
  meanReward: number;
  stdReward: number;
  /** Every sample earned the same reward: advantages are all 0 and the group teaches nothing (DAPO drops these). */
  degenerate: boolean;
  samples: GroupSample[];
}

export interface GroupOptions {
  /** Smallest group to export (default 2). */
  minGroupSize?: number;
  /**
   * "mean": advantage = r - mean (Dr. GRPO style, no std term, default).
   * "std": advantage = (r - mean) / (std + eps) (original GRPO).
   */
  normalize?: "mean" | "std";
  /** Keep groups whose rewards are all equal (default false). */
  keepDegenerate?: boolean;
  /**
   * Reward for a sample whose guard tripped for tampering (tests modified / self-graded). Default null: such samples are left out,
   * since a reward-guarded sample carries no verified signal. Set e.g. -0.5 to teach "do not edit tests" explicitly.
   */
  tamperReward?: number | null;
  /** Cap on group size, keeping the highest and lowest rewards so the contrast survives (default none). */
  maxGroupSize?: number;
}

const EPS = 1e-6;

export function groupAdvantages(rewards: readonly number[], normalize: "mean" | "std" = "mean"): { advantages: number[]; mean: number; std: number } {
  const n = rewards.length;
  const mean = n > 0 ? rewards.reduce((a, b) => a + b, 0) / n : 0;
  const std = n > 0 ? Math.sqrt(rewards.reduce((s, r) => s + (r - mean) ** 2, 0) / n) : 0;
  const advantages = rewards.map((r) => (normalize === "std" ? (std < EPS ? 0 : (r - mean) / (std + EPS)) : r - mean));
  return { advantages, mean, std };
}

const isTamper = (t: Trajectory): boolean => t.reward.guard.reasons.some((r) => r === "tests-modified" || r === "self-graded");

export function buildGroups(trajectories: readonly Trajectory[], opts: GroupOptions = {}): Group[] {
  const minSize = opts.minGroupSize ?? 2;
  const byPrompt = new Map<string, Trajectory[]>();
  for (const t of trajectories) {
    if (t.split === "heldout") continue;
    let reward: number | null = null;
    if (!t.reward.guard.tripped) reward = t.reward.total;
    else if (isTamper(t) && opts.tamperReward !== undefined && opts.tamperReward !== null) reward = opts.tamperReward;
    if (reward === null) continue;
    const a = byPrompt.get(t.promptHash);
    if (a === undefined) byPrompt.set(t.promptHash, [t]); else a.push(t);
  }
  const groups: Group[] = [];
  for (const [promptHash, list] of byPrompt) {
    let ts = list;
    const rewardOf = (t: Trajectory): number => (t.reward.guard.tripped ? (opts.tamperReward ?? 0) : t.reward.total);
    if (opts.maxGroupSize !== undefined && ts.length > opts.maxGroupSize) {
      const sorted = [...ts].sort((a, b) => rewardOf(b) - rewardOf(a));
      const half = Math.floor(opts.maxGroupSize / 2);
      ts = [...sorted.slice(0, opts.maxGroupSize - half), ...sorted.slice(sorted.length - half)];
    }
    if (ts.length < minSize) continue;
    const rewards = ts.map(rewardOf);
    const { advantages, mean, std } = groupAdvantages(rewards, opts.normalize ?? "mean");
    const degenerate = std < EPS;
    if (degenerate && opts.keepDegenerate !== true) continue;
    const promptText = ts.find((t) => t.promptText !== undefined)?.promptText;
    groups.push({
      promptHash, ...(promptText !== undefined ? { promptText } : {}),
      size: ts.length, meanReward: mean, stdReward: std, degenerate,
      samples: ts.map((t, i) => ({
        trajectoryId: t.trajectoryId, attemptId: t.attemptId, reward: rewards[i]!, advantage: advantages[i]!,
        decision: t.decision, actions: t.actions, verified: t.verification.status === "pass" && t.verification.source === "harness",
      })),
    });
  }
  return groups.sort((a, b) => a.promptHash.localeCompare(b.promptHash));
}

/* -------------------------------------------------------------------- RFT */

export interface RftOptions {
  /** Most verified passes kept per prompt, best reward first (default 4): keeps easy prompts from dominating. */
  maxPerPrompt?: number;
}

export interface RftRow {
  promptHash: string;
  promptText?: string;
  trajectoryId: string;
  decision: Trajectory["decision"];
  actions: Trajectory["actions"];
  reward: number;
}

/** Verified passes only: harness verdict pass, guard clear, train split. Never a fail, an unverified pass or a held-out task. */
export function buildRftSet(trajectories: readonly Trajectory[], opts: RftOptions = {}): RftRow[] {
  const cap = opts.maxPerPrompt ?? 4;
  const good = trajectories.filter((t) => t.split !== "heldout" && !t.reward.guard.tripped && t.verification.status === "pass" && t.verification.source === "harness" && t.verification.ran && t.reward.components.outcome === 1);
  const byPrompt = new Map<string, Trajectory[]>();
  const seen = new Set<string>();
  for (const t of good) {
    if (seen.has(t.trajectoryId)) continue;
    seen.add(t.trajectoryId);
    const a = byPrompt.get(t.promptHash);
    if (a === undefined) byPrompt.set(t.promptHash, [t]); else a.push(t);
  }
  const rows: RftRow[] = [];
  for (const [promptHash, list] of byPrompt) {
    for (const t of [...list].sort((a, b) => b.reward.total - a.reward.total || a.trajectoryId.localeCompare(b.trajectoryId)).slice(0, cap)) {
      rows.push({ promptHash, ...(t.promptText !== undefined ? { promptText: t.promptText } : {}), trajectoryId: t.trajectoryId, decision: t.decision, actions: t.actions, reward: t.reward.total });
    }
  }
  return rows.sort((a, b) => a.promptHash.localeCompare(b.promptHash) || b.reward - a.reward);
}

/* ------------------------------------------------------------------ JSONL */

export const toJsonl = (rows: readonly unknown[]): string => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : "");

/** Atomic write (temp file then rename) to a caller-chosen path. Returns the row count. */
export function writeJsonl(file: string, rows: readonly unknown[]): number {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  fs.writeFileSync(tmp, toJsonl(rows));
  fs.renameSync(tmp, file);
  return rows.length;
}
