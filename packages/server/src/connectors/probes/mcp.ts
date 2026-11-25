/** MCP initialize probe: initialize + notifications/initialized + tools/list (read-only), then kill. */
import type { ConnectorDeps, ResolvedTarget } from "../types.js";
import { argsOf, commandOf } from "./basics.js";

export interface McpProbe {
  ok: boolean;
  serverName: string | null;
  protocolVersion: string | null;
  tools: string[];
  ms: number;
  reason?: string;
}

export async function probeMcp(t: ResolvedTarget, args: string[], deps: ConnectorDeps, timeoutMs: number): Promise<McpProbe> {
  const started = deps.now();
  const fail = (reason: string): McpProbe => ({ ok: false, serverName: null, protocolVersion: null, tools: [], ms: deps.now() - started, reason });
  const s = deps.session(commandOf(t), argsOf(t, args));
  if (s === null) return fail("could not start");
  try {
    s.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "harness-connector-probe", version: "0.0.0" } } }) + "\n");
    const line = await s.waitFor((l) => /"id"\s*:\s*1\b/.test(l) && l.trim().startsWith("{"), timeoutMs);
    if (line === null) return fail(s.exited() ? "exited before answering" : "no answer within " + timeoutMs + " ms");
    const msg = JSON.parse(line) as { result?: { serverInfo?: { name?: string }; protocolVersion?: string } };
    if (msg.result?.serverInfo === undefined) return fail("not an MCP initialize result (no serverInfo)");
    s.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    s.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    const tl = await s.waitFor((l) => /"id"\s*:\s*2\b/.test(l), Math.min(timeoutMs, 3000));
    let tools: string[] = [];
    if (tl !== null) {
      try {
        tools = ((JSON.parse(tl) as { result?: { tools?: Array<{ name: string }> } }).result?.tools ?? []).map((x) => x.name);
      } catch {
        /* ignore */
      }
    }
    return { ok: true, serverName: msg.result.serverInfo.name ?? null, protocolVersion: msg.result.protocolVersion ?? null, tools, ms: deps.now() - started };
  } catch (e) {
    return fail((e as Error).message);
  } finally {
    await s.kill();
  }
}
