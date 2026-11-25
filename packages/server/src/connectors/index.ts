/**
 * Generic connector layer. Entry points:
 *   probeCli / probeDesktop -> evidence (read-only, time-boxed probes)
 *   planCli / planDesktop / planWeb -> ordered ways with explanations
 *   runPlan -> tries the ways in order with automatic fallback, honest outcomes
 *   deriveEndpointInjection -> point any CLI at our local OpenAI-compatible endpoint
 *   ProfileStore -> learned per-app profile, re-probed after an upgrade
 * Nothing here names a particular app: behaviour comes from help text, handshakes and cookbook.json.
 */
import { newProfile, staleReason, type ConnectorProfile } from "./profile.js";
import { probeCli, type CliEvidence, type ProbeOptions } from "./evidence.js";
import { planCli, type ConnectionPlan } from "./planner.js";
import { runPlan, type PlanRun, type RunContext } from "./runner.js";
import type { ConnectorDeps, Target } from "./types.js";

export * from "./types.js";
export * from "./taxonomy.js";
export * from "./planner.js";
export * from "./runner.js";
export * from "./profile.js";
export * from "./evidence.js";
export * from "./capabilities.js";
export * from "./endpoint-injection.js";
export { COOKBOOK } from "./cookbook.js";
export { classifyFailureText, extractAnswer, stripAnsi } from "./text.js";
export { resolveTarget } from "./resolve.js";
export * from "./wsl.js";
export * from "./user-command.js";
export { realDeps, launchSpec, isCmdSafeArg } from "./deps.js";
export { probeDesktop, detectFrameworks, listInstallFiles, cdpPortFromCmdline, probeCdp, type DesktopEvidence, type DesktopTarget, type UiaSniffDriver } from "./probes/desktop.js";
export { identifyHttp } from "./probes/http.js";
export { parseHelp } from "./probes/help-parse.js";

export interface Discovered {
  evidence: CliEvidence;
  plan: ConnectionPlan;
  /** The stored profile was missing or stale, so the program was probed again. */
  reprobed: boolean;
  staleReason: string | null;
  profile: ConnectorProfile;
}

/** Probe (or reuse a fresh profile) and plan. The profile only skips nothing but the decision memory: probing is cheap and re-run when stale. */
export async function discoverCli(target: Target, deps: ConnectorDeps, stored: ConnectorProfile | null, opts: ProbeOptions = {}): Promise<Discovered> {
  const evidence = await probeCli(target, deps, opts);
  const current = { appVersion: evidence.version, resolvedPath: evidence.target.resolved };
  const why = stored === null ? "no stored profile" : staleReason(stored, current, deps.now());
  const profile = stored !== null && why === null ? stored : newProfile({ command: target.command, ...(target.key !== undefined ? { key: target.key } : {}), resolvedPath: current.resolvedPath, appVersion: current.appVersion, now: deps.now() });
  // A fresh profile that never learned the CLI's version (it was not readable then) records it now, so a later upgrade is noticed.
  if (why === null && profile.appVersion === null && current.appVersion !== null) profile.appVersion = current.appVersion;
  const plan = planCli(evidence, why === null ? profile : null);
  profile.wayIds = plan.ways.map((w) => w.id);
  return { evidence, plan, reprobed: why !== null, staleReason: why, profile };
}

/** discover + run in one call. */
export async function connectCli(target: Target, deps: ConnectorDeps, ctx: RunContext, stored: ConnectorProfile | null = null, opts: ProbeOptions = {}): Promise<Discovered & { run: PlanRun }> {
  const d = await discoverCli(target, deps, stored, opts);
  const run = await runPlan(d.evidence.target, d.plan, ctx, deps, d.profile);
  return { ...d, run, profile: run.profile ?? d.profile };
}
