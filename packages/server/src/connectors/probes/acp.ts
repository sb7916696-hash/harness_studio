/** ACP handshake probe: `initialize` only (no session, no prompt), then the process tree is killed. */
import type { ConnectorDeps, ResolvedTarget } from "../types.js";
import { argsOf, commandOf } from "./basics.js";

export interface AcpProbe {
  ok: boolean;
  protocolVersion: number | null;
  agentName: string | null;
  authMethods: string[];
  loadSession: boolean;
  ms: number;
  reason?: string;
}

export const ACP_INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "harness-connector-probe", version: "0.0.0" } },
};

export async function probeAcp(t: ResolvedTarget, args: string[], deps: ConnectorDeps, timeoutMs: number): Promise<AcpProbe> {
  const started = deps.now();
  const bad = (reason: string): AcpProbe => ({ ok: false, protocolVersion: null, agentName: null, authMethods: [], loadSession: false, ms: deps.now() - started, reason });
  const s = deps.session(commandOf(t), argsOf(t, args));
  if (s === null) return bad("could not start");
  try {
    s.write(JSON.stringify(ACP_INITIALIZE) + "\n");
    const line = await s.waitFor((l) => /"id"\s*:\s*1\b/.test(l) && l.trim().startsWith("{"), timeoutMs);
    if (line === null) return bad(s.exited() ? "exited before answering: " + s.stderr().slice(0, 120) : "no answer within " + timeoutMs + " ms");
    let msg: { result?: Record<string, unknown> };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return bad("not JSON");
    }
    const r = msg.result;
    if (r === undefined || typeof r["protocolVersion"] !== "number") return bad("no protocolVersion in result");
    const info = r["agentInfo"] as { name?: string } | undefined;
    const am = Array.isArray(r["authMethods"]) ? (r["authMethods"] as Array<{ id?: string }>).map((a) => a.id ?? "?") : [];
    const caps = r["agentCapabilities"] as { loadSession?: boolean } | undefined;
    return { ok: true, protocolVersion: r["protocolVersion"] as number, agentName: info?.name ?? null, authMethods: am, loadSession: caps?.loadSession === true, ms: deps.now() - started };
  } finally {
    await s.kill();
  }
}
