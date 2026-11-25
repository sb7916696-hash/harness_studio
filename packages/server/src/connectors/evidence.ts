/** Orchestrates the CLI probes for an unknown executable into one CliEvidence. No app names anywhere. */
import { deriveCapabilities, type Capability } from "./capabilities.js";
import { COOKBOOK } from "./cookbook.js";
import { probeAcp, type AcpProbe } from "./probes/acp.js";
import { probeBasics, type BasicsProbe } from "./probes/basics.js";
import { probeMcp, type McpProbe } from "./probes/mcp.js";
import { probePackage, type PackageInfo } from "./probes/package.js";
import { probePty, type PtyProbe } from "./probes/pty.js";
import { resolveTarget } from "./resolve.js";
import type { ConnectorDeps, ResolvedTarget, Target } from "./types.js";

export interface Confirmation {
  ok: boolean;
  /** The invocation that worked (or the last tried). */
  args: string[];
  reason?: string;
  detail?: AcpProbe | McpProbe;
}

export interface CliEvidence {
  subject: "cli";
  target: ResolvedTarget;
  version: string | null;
  basics: BasicsProbe | null;
  capabilities: Capability[];
  /** Live confirmations by mechanism id. */
  confirmations: Partial<Record<"acp" | "mcp-worker", Confirmation>>;
  pty: PtyProbe | null;
  package: PackageInfo;
  notes: string[];
  ms: number;
}

export interface ProbeOptions {
  /** Time box of each probe step. Default 8000. */
  timeoutMs?: number;
  /** "auto": sniff a PTY only when nothing else answers prompts. */
  pty?: "auto" | "always" | "never";
}

export async function probeCli(target: Target, deps: ConnectorDeps, opts: ProbeOptions = {}): Promise<CliEvidence> {
  const started = deps.now();
  const timeoutMs = opts.timeoutMs ?? 8000;
  const t = resolveTarget(target, deps);
  const notes = [...t.notes];
  const empty = (): CliEvidence => ({ subject: "cli", target: t, version: null, basics: null, capabilities: [], confirmations: {}, pty: null, package: probePackage(t, deps), notes, ms: deps.now() - started });
  if (t.resolved === null && !/[\\/]/.test(t.command)) return empty();

  const wanted = (f: { subcommands: Map<string, string> }): string[] => {
    const names = [...COOKBOOK.subcommands.acp.names, ...COOKBOOK.subcommands.mcp.names, ...COOKBOOK.subcommands.serve.names, ...COOKBOOK.subcommands.headless.names];
    return names.filter((n) => f.subcommands.has(n));
  };
  const basics = await probeBasics(t, deps, { timeoutMs, subcommands: wanted });
  if (basics.spawnError !== null) notes.push("could not start: " + basics.spawnError);
  for (const x of basics.timedOut) notes.push("timed out (" + timeoutMs + " ms): " + x);
  const capabilities = deriveCapabilities(basics.facts, basics.subHelp);
  const confirmations: CliEvidence["confirmations"] = {};

  const acp = capabilities.find((c) => c.mechanism === "acp");
  if (acp !== undefined) {
    let last: Confirmation = { ok: false, args: [], reason: "no candidate" };
    for (const inv of acp.invocations.slice(0, 2)) {
      const r = await probeAcp(t, inv.args, deps, Math.min(timeoutMs, 5000));
      last = { ok: r.ok, args: inv.args, ...(r.reason !== undefined ? { reason: r.reason } : {}), detail: r };
      if (r.ok) break;
    }
    confirmations.acp = last;
    if (!last.ok) notes.push("ACP advertised but handshake failed: " + (last.reason ?? "?"));
  }
  const mcp = capabilities.find((c) => c.mechanism === "mcp-worker");
  if (mcp !== undefined) {
    let last: Confirmation = { ok: false, args: [], reason: "no candidate" };
    for (const inv of mcp.invocations.slice(0, 3)) {
      const r = await probeMcp(t, inv.args, deps, Math.min(timeoutMs, 5000));
      last = { ok: r.ok, args: inv.args, ...(r.reason !== undefined ? { reason: r.reason } : {}), detail: r };
      if (r.ok) break;
    }
    confirmations["mcp-worker"] = last;
  }

  const answers = capabilities.some((c) => ["headless-structured", "headless-text", "http-api"].includes(c.mechanism)) || confirmations.acp?.ok === true;
  const mode = opts.pty ?? "auto";
  let pty: PtyProbe | null = null;
  if (mode === "always" || (mode === "auto" && !answers && basics.spawnError === null)) {
    pty = await probePty(t, [], deps, { timeoutMs: Math.min(timeoutMs, 6000) });
    if (!pty.available) notes.push("no pseudo-terminal available here");
  }
  return { subject: "cli", target: t, version: basics.version, basics, capabilities, confirmations, pty, package: probePackage(t, deps), notes, ms: deps.now() - started };
}
