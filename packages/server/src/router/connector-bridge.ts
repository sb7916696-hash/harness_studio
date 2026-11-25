/**
 * The bridge between the generic connector layer (src/connectors) and the live router.
 *
 * What it does, and nothing more:
 *  - maps a connector `ConnectionPlan` to the router's `WayOption`s and badges (taxonomy badge ids),
 *  - builds a `CliAgentDef` for a CLI the catalog does not know, so the existing transports can run it,
 *  - keeps the learned `ConnectorProfile` of such a CLI under `<data>/connectors/<key>.json` (ProfileStore),
 *  - reports needs-login / needs-payment as states, never as failures.
 *
 * Only ways the live runners can execute are turned into WayOptions: ACP (live session), plain-text headless
 * and the hidden terminal. Structured-output headless, local HTTP servers and MCP server mode are kept in the
 * plan (and shown in its explanation) but are not handed to the old runners, which cannot read them.
 */
import fs from "node:fs";
import path from "node:path";
import {
  COOKBOOK,
  discoverCli,
  mechanismById,
  newProfile,
  profileKey,
  ProfileStore,
  realDeps,
  recordFailure,
  recordSuccess,
  type ConnectionPlan,
  type ConnectorDeps,
  type ConnectorProfile,
  type Discovered,
  type MechanismId,
  type PlannedWay,
  type ProfileFs,
  type Target,
} from "../connectors/index.js";
import { CLI_AGENTS, type CliAgentDef } from "../agents.js";
import type { TransportBadge, WayOption } from "./connect.js";

/** The router's badge for a connector mechanism (taxonomy alignment); null when the router has none (desktop, web). */
export function badgeOfMechanism(id: MechanismId): TransportBadge | null {
  const b = mechanismById(id).badge;
  return b === "CLI-ACP" || b === "LOCAL-HTTP" || b === "CLI-HEADLESS" || b === "PTY" || b === "MCP-WORKER" || b === "DESKTOP" ? b : null;
}

/** A WayOption the live runners can execute, or null when this planned way is reported only. */
export function wayOptionFromPlanned(w: PlannedWay, file: string | null, baseArgs: string[] = []): WayOption | null {
  if (w.confirmed === false && w.mechanism === "acp") return null; // advertised, handshake failed: not offered to the old runner
  if (w.mechanism === "acp") {
    return { id: "ACP · live session · found by probe (" + (w.invocation?.args.join(" ") ?? "?") + ") · <tool_call> text", args: [], inline: true, structured: false, transport: "CLI-ACP", plannedId: w.id };
  }
  if (w.mechanism === "headless-text" && w.invocation !== null && w.invocation.parser === "text" && w.invocation.args.includes("{prompt}")) {
    const readOnly = w.invocation.readOnly;
    const guard = readOnly.length > 0 ? readOnly.join(" ") : "no read-only mode";
    const args = [...baseArgs, ...w.invocation.args, ...readOnly, ...w.invocation.ephemeral];
    return { id: guard + " · <tool_call> text · prompt inline · found by probe (" + w.invocation.id + ")", args, inline: true, structured: false, transport: "CLI-HEADLESS", plannedId: w.id };
  }
  if (w.mechanism === "pty" && file !== null) {
    return { id: "hidden terminal (PTY) · its own tools on · found by probe", args: [...baseArgs], inline: true, structured: false, transport: "PTY", file, actsItself: true, plannedId: w.id };
  }
  return null;
}

/** The runnable ways of a plan, best first (the plan's own order). */
export function waysFromPlan(plan: ConnectionPlan, file: string | null, baseArgs: string[] = []): WayOption[] {
  const out: WayOption[] = [];
  for (const w of plan.ways) {
    const o = wayOptionFromPlanned(w, file, baseArgs);
    if (o !== null && !out.some((x) => x.id === o.id)) out.push(o);
  }
  return out;
}

/** What the plan found but the old runners cannot drive, in words (shown next to the connection). */
export function notRunnable(plan: ConnectionPlan): string[] {
  const out: string[] = [];
  for (const w of [...plan.ways, ...plan.tools]) {
    if (wayOptionFromPlanned(w, "x") !== null) continue;
    out.push(w.mechanism + ": " + w.label + (w.confirmed === false ? " (handshake failed)" : ""));
  }
  return out;
}

/** Plain-text explanation of a plan: its own lines and one `explain` line per way. */
export function explainPlan(plan: ConnectionPlan): string[] {
  return [...plan.explanation, ...plan.ways.flatMap((w) => w.explain.map((e) => w.mechanism + ": " + e)), ...plan.tools.flatMap((w) => w.explain.map((e) => w.mechanism + " (tools only): " + e))];
}

/** An agent definition for a CLI the table and catalog do not know, from what the probes found. Null when no runnable way exists. */
export function defFromPlan(target: Target, plan: ConnectionPlan, id?: string, name?: string): CliAgentDef | null {
  const text = plan.ways.map((w) => wayOptionFromPlanned(w, null, target.baseArgs ?? [])).find((o) => o !== null && o.transport === "CLI-HEADLESS") ?? null;
  const acp = plan.ways.find((w) => w.mechanism === "acp" && w.confirmed === true && w.invocation !== null) ?? null;
  const pty = plan.ways.find((w) => w.mechanism === "pty") ?? null;
  if (text === null && acp === null && pty === null) return null;
  const key = profileKey(target.command);
  const base = target.baseArgs ?? [];
  return {
    id: id ?? "auto-" + key,
    name: name ?? key + " (found by its probes)",
    commands: [target.command],
    helpArgs: ["--help"],
    requires: [],
    args: text !== null ? (prompt) => text.args.map((a) => (a === "{prompt}" ? prompt : a)) : () => [],
    ...(acp !== null && acp.invocation !== null ? { acp: { args: [...base, ...acp.invocation.args], helpArgs: [], requires: [] } } : {}),
    ...(text === null ? { acpOnly: true } : {}),
  };
}

/** Adds the def to the live agent table (once). */
export function registerAgentDef(def: CliAgentDef): CliAgentDef {
  const existing = CLI_AGENTS.find((d) => d.id === def.id);
  if (existing !== undefined) return existing;
  CLI_AGENTS.push(def);
  return def;
}

/** Real file system for the ProfileStore. */
export const realProfileFs: ProfileFs = {
  readFile: (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
  writeFile: (p, c) => fs.writeFileSync(p, c),
  mkdirp: (p) => {
    fs.mkdirSync(p, { recursive: true });
  },
};

export const profileStoreAt = (dataDir: string): ProfileStore => new ProfileStore(path.join(dataDir, "connectors"), realProfileFs);

/** How the router asks for connector discovery of a CLI it has no definition for. */
export interface UnknownCliHooks {
  /** The program to probe for this agent, or null (then nothing is probed). */
  target: (agent: { id: string; command?: string }, def: CliAgentDef | undefined) => Target | null;
  deps?: ConnectorDeps;
  profiles?: ProfileStore | null;
  /** Probe time box per step. */
  timeoutMs?: number;
  /** Tests replace discovery with a canned result. */
  discover?: (target: Target, deps: ConnectorDeps, stored: ConnectorProfile | null) => Promise<Discovered>;
}

export interface UnknownCliResult {
  discovered: Discovered;
  /** needs-login / needs-payment are states: the CLI was not tried again. */
  blocked: "needs-login" | "needs-payment" | null;
  ways: WayOption[];
  def: CliAgentDef | null;
}

/** Probes an unknown CLI (read-only, time-boxed), keeping the learned profile; `force` ignores a remembered login/payment block. */
export async function discoverUnknown(h: UnknownCliHooks, target: Target, force: boolean, pty: "auto" | "never" = "auto"): Promise<UnknownCliResult> {
  const deps = h.deps ?? realDeps();
  const key = profileKey(target.command);
  let stored = h.profiles?.load(key) ?? null;
  if (force && stored !== null) stored = { ...stored, blocked: null };
  const discover = h.discover ?? ((t, d, s) => discoverCli(t, d, s, { pty, ...(h.timeoutMs !== undefined ? { timeoutMs: h.timeoutMs } : {}) }));
  const discovered = await discover(target, deps, stored);
  h.profiles?.save(discovered.profile);
  const status = discovered.plan.status;
  const blocked = status === "needs-login" || status === "needs-payment" ? status : null;
  const file = discovered.evidence.target.resolved;
  const ways = blocked === null ? waysFromPlan(discovered.plan, file, target.baseArgs ?? []) : [];
  return { discovered, blocked, ways, def: blocked === null ? defFromPlan(target, discovered.plan) : null };
}

/** The proof's result goes back into the profile: success clears failures; a login/payment text blocks without retrying. */
export function recordProof(h: UnknownCliHooks, d: Discovered, way: WayOption, result: { ok: boolean; ms: number; error?: string }, now: number): void {
  if (h.profiles === undefined || h.profiles === null || way.plannedId === undefined) return;
  let p = d.profile ?? newProfile({ command: d.evidence.target.command, resolvedPath: d.evidence.target.resolved, appVersion: d.evidence.version, now });
  if (result.ok) p = recordSuccess(p, way.plannedId, result.ms, now);
  else {
    const err = result.error ?? "";
    const outcome = new RegExp(COOKBOOK.patterns.payment, "i").test(err) ? "needs-payment" : new RegExp(COOKBOOK.patterns.login, "i").test(err) ? "needs-login" : "failed";
    p = recordFailure(p, way.plannedId, outcome, now);
  }
  d.profile = p;
  h.profiles.save(p);
}
