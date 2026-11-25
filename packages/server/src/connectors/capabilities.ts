/**
 * Turns parsed help (top level + a few subcommand helps) into capabilities: each a mechanism with
 * the concrete invocations to try, best first. Pure; driven only by cookbook.json.
 */
import { COOKBOOK, type ApprovalPattern } from "./cookbook.js";
import { parseHelp, type HelpFacts } from "./probes/help-parse.js";
import type { MechanismId } from "./types.js";

export interface Invocation {
  id: string;
  /** Arguments after the target's own; `{prompt}` and `{port}` are filled when run. */
  args: string[];
  promptVia: "arg" | "stdin" | "none";
  parser: "ndjson" | "json" | "text";
  /** Flags that make this invocation non-interactive if it asks for approval (not applied by default). */
  approval: ApprovalPattern[];
  /** Flags that would make it read-only, when the help offers them. */
  readOnly: string[];
  sessionFlags: string[];
  cwdFlag: string | null;
  ephemeral: string[];
  source: string;
}

export interface Capability {
  mechanism: MechanismId;
  invocations: Invocation[];
  evidence: string[];
  /** 0..1 before any live confirmation. */
  confidence: number;
}

function scopeInfo(scope: HelpFacts[]) {
  const anyHas = (flag: string) => scope.some((s) => s.flags.has(flag));
  return {
    approval: COOKBOOK.approval.filter((a) => anyHas(a.flag)),
    readOnly: COOKBOOK.readOnlyFlags.filter((r) => anyHas(r.flag)).flatMap((r) => [r.flag, r.value]),
    sessionFlags: COOKBOOK.sessionFlags.filter(anyHas),
    cwdFlag: COOKBOOK.cwdFlags.find(anyHas) ?? null,
    ephemeral: COOKBOOK.ephemeralFlags.filter(anyHas),
  };
}

function structuredVariants(scope: HelpFacts[]): Array<{ id: string; args: string[]; parser: "ndjson" | "json" }> {
  const out: Array<{ id: string; args: string[]; parser: "ndjson" | "json" }> = [];
  for (const p of COOKBOOK.structured) {
    const fact = scope.map((s) => s.flags.get(p.flag)).find((x) => x !== undefined);
    if (fact === undefined) continue;
    if (p.values.length === 0) {
      out.push({ id: p.id, args: [p.flag, ...p.extraArgs], parser: p.parser });
      continue;
    }
    const value = p.values.find((v) => scope.some((s) => [...s.flags.values()].some((x) => x.flag === p.flag && x.line.includes(v))));
    if (value !== undefined) out.push({ id: p.id + ":" + value, args: [p.flag, value, ...p.extraArgs], parser: value === "json" ? "json" : "ndjson" });
  }
  return out;
}

/** `subHelp` maps a subcommand name to its parsed `<sub> --help`. */
export function deriveCapabilities(top: HelpFacts, subHelp: Record<string, HelpFacts>): Capability[] {
  const caps: Capability[] = [];
  const subNames = new Set(top.subcommands.keys());
  const inv = (id: string, args: string[], parser: Invocation["parser"], promptVia: Invocation["promptVia"], scope: HelpFacts[], source: string): Invocation => ({
    id,
    args,
    promptVia,
    parser,
    ...scopeInfo(scope),
    source,
  });

  // ACP
  const acpInv: Invocation[] = [];
  for (const n of COOKBOOK.subcommands.acp.names) if (subNames.has(n)) acpInv.push(inv("acp-sub:" + n, [n], "text", "none", [subHelp[n] ?? top, top], "subcommand"));
  for (const f of COOKBOOK.flags.acp.names) if (top.flags.has(f)) acpInv.push(inv("acp-flag:" + f, [f], "text", "none", [top], "flag"));
  if (acpInv.length > 0) caps.push({ mechanism: "acp", invocations: acpInv, evidence: acpInv.map((i) => i.id), confidence: top.mentions.acp ? 0.8 : 0.6 });

  // MCP server mode
  const mcpInv: Invocation[] = [];
  for (const n of COOKBOOK.subcommands.mcp.names) {
    if (!subNames.has(n)) continue;
    const sh = subHelp[n];
    mcpInv.push(inv("mcp-sub:" + n, [n], "text", "none", [top], "subcommand"));
    for (const w of COOKBOOK.subcommands.mcp.serveWords ?? []) if (sh?.subcommands.has(w) === true) mcpInv.push(inv("mcp-sub:" + n + " " + w, [n, w], "text", "none", [top], "subcommand"));
  }
  for (const f of COOKBOOK.flags.mcp.names) if (top.flags.has(f)) mcpInv.push(inv("mcp-flag:" + f, [f], "text", "none", [top], "flag"));
  if (mcpInv.length > 0) caps.push({ mechanism: "mcp-worker", invocations: mcpInv, evidence: mcpInv.map((i) => i.id), confidence: top.mentions.mcp ? 0.7 : 0.5 });

  // HTTP server
  const httpInv: Invocation[] = [];
  for (const n of COOKBOOK.subcommands.serve.names) {
    if (!subNames.has(n)) continue;
    const sh = subHelp[n] ?? top;
    const pf = (COOKBOOK.subcommands.serve.portFlags ?? []).find((p) => sh.flags.has(p) && !/prompt|print/i.test(sh.flags.get(p)?.line ?? "")) ?? "--port";
    httpInv.push(inv("serve-sub:" + n, [n, pf, "{port}"], "json", "none", [sh, top], "subcommand"));
  }
  if (httpInv.length > 0) caps.push({ mechanism: "http-api", invocations: httpInv, evidence: httpInv.map((i) => i.id), confidence: 0.6 });

  // Headless one-shot: a prompt flag at top level, or an exec/run subcommand. The prompt goes right after the lead word.
  const structured: Invocation[] = [];
  const text: Invocation[] = [];
  const add = (lead: string, label: string, scope: HelpFacts[]) => {
    for (const v of structuredVariants(scope)) structured.push(inv(label + "+" + v.id, [lead, "{prompt}", ...v.args], v.parser, "arg", scope, label));
    text.push(inv(label, [lead, "{prompt}"], "text", "arg", scope, label));
  };
  for (const n of COOKBOOK.subcommands.headless.names) {
    if (!subNames.has(n)) continue;
    add(n, "sub:" + n, [subHelp[n] ?? top, top]);
  }
  const seenLines = new Set<string>();
  for (const f of COOKBOOK.flags.prompt.names) {
    const fact = top.flags.get(f);
    if (fact === undefined) continue;
    // "-p, --print <prompt>" is one option with two spellings: try it once.
    if (seenLines.has(fact.line)) continue;
    seenLines.add(fact.line);
    if (/\bport\b/i.test(fact.line) && !/prompt|print|message|query/i.test(fact.line)) continue;
    add(f, "flag:" + f, [top]);
  }
  if (structured.length > 0) caps.push({ mechanism: "headless-structured", invocations: structured, evidence: structured.map((i) => i.id), confidence: 0.75 });
  if (text.length > 0) caps.push({ mechanism: "headless-text", invocations: text, evidence: text.map((i) => i.id), confidence: 0.65 });
  return caps;
}

export { parseHelp };
