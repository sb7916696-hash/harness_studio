/**
 * Approval flags (connectors/cookbook.json "approval", each with a risk) on the router path. A flag that answers an agent's own approval
 * prompts lets the agent act without asking, so it is applied ONLY when all of these hold, and never otherwise:
 *   1. the way is one that may act at all (connect.ts wayMayAct, the single definition, not copied here);
 *   2. the user allowed that agent direct file access (the router's policy, the same gate that decides c.acts);
 *   3. a `medium` or `high` risk flag also needs the user's explicit consent (the same rule as connectors/runner.ts approvalFlagFor).
 * Generic: it reads only the way, the policy answers and the cookbook options it is given, never an app name.
 */
import type { ApprovalPattern } from "../connectors/cookbook.js";
import { wayMayAct } from "./connect.js";
import type { Way } from "./cli-text.js";

const RISK = { low: 0, medium: 1, high: 2 } as const;

export interface ApprovalGate {
  allowed: boolean;
  /** Arguments to add to the next fresh call (empty when not allowed). */
  args: string[];
  /** The option chosen, when one was. */
  chosen?: ApprovalPattern;
  /** Why, in words (shown on the task). */
  reason: string;
}

export function gateApproval(i: { way: Way & { id?: string; actsItself?: boolean }; mayActDirectly: boolean; consentHighRisk: boolean; options: readonly ApprovalPattern[] }): ApprovalGate {
  if (i.options.length === 0) return { allowed: false, args: [], reason: "no approval flag is known for this agent" };
  if (!wayMayAct(i.way)) return { allowed: false, args: [], reason: "this way is read-only (it cannot act), so no approval flag is applied" };
  if (!i.mayActDirectly) return { allowed: false, args: [], reason: "the user has not given this agent direct file access, so no approval flag is applied" };
  const opt = [...i.options].sort((a, b) => RISK[a.risk] - RISK[b.risk])[0]!;
  // Medium and high both skip approvals for more than file edits (shell commands): the user's consent is needed (security plan F8).
  if (opt.risk !== "low" && !i.consentHighRisk) return { allowed: false, args: [], chosen: opt, reason: "only a " + opt.risk + "-risk flag (" + opt.flag + ") exists and the user has not consented" };
  return { allowed: true, args: opt.value !== undefined ? [opt.flag, opt.value] : [opt.flag], chosen: opt, reason: "applied " + opt.flag + " (" + opt.risk + " risk)" };
}
