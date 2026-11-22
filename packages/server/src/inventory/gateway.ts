/**
 * OpenClaw Gateway agent targets as an optional inventory source: GET /v1/models, read-only, through the
 * caller's own client (openclaw/client.ts: loopback check, token from the vault, deadline). When no Gateway is
 * configured the caller passes nothing and the report has no `openclaw` section at all. An unreachable
 * Gateway is a normal answer (`reachable: false`), never an error.
 */
import { scrubString } from "./redact.js";
import type { GatewaySection, GatewayTarget } from "./types.js";

export function targetOf(id: string): GatewayTarget {
  if (id === "openclaw") return { id, kind: "gateway", agentId: null };
  if (id === "openclaw/default") return { id, kind: "default", agentId: null };
  const m = /^openclaw\/(.+)$/.exec(id);
  return m !== null ? { id, kind: "agent", agentId: m[1]! } : { id, kind: "agent", agentId: null };
}

export async function scanGateway(models: () => Promise<Array<{ id: string }>>): Promise<GatewaySection> {
  try {
    const rows = await models();
    const seen = new Set<string>();
    const targets: GatewayTarget[] = [];
    for (const r of rows) {
      if (typeof r.id !== "string" || r.id === "" || r.id.length > 200 || seen.has(r.id)) continue;
      seen.add(r.id);
      targets.push(targetOf(r.id));
    }
    return { source: "openclaw-gateway", reachable: true, targets };
  } catch (e) {
    // OpenClawError messages are already token-scrubbed; scrub again for key shapes.
    return { source: "openclaw-gateway", reachable: false, targets: [], error: scrubString(String((e as Error).message ?? e)).slice(0, 200) };
  }
}
