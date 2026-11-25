/** Identifies what a local HTTP server speaks (OpenAI-compatible /v1, Ollama, health-only) by GETting well-known paths. */
import { COOKBOOK } from "../cookbook.js";
import type { ConnectorDeps } from "../types.js";

export interface HttpIdentity {
  reachable: boolean;
  kind: "openai-compat" | "ollama" | "global-health" | "health" | "unknown";
  baseUrl: string;
  models: string[];
}

export async function identifyHttp(baseUrl: string, deps: ConnectorDeps, timeoutMs: number): Promise<HttpIdentity> {
  let reachable = false;
  for (const p of COOKBOOK.http.identify) {
    const r = await deps.http("GET", baseUrl.replace(/\/$/, "") + p.path, timeoutMs);
    if (r === null) continue;
    reachable = true;
    if (r.status >= 200 && r.status < 300 && (p.bodyRegex === "" || new RegExp(p.bodyRegex, "i").test(r.body))) {
      let models: string[] = [];
      try {
        const j = JSON.parse(r.body) as { data?: Array<{ id: string }>; models?: Array<{ name?: string; id?: string }> };
        models = (j.data ?? j.models ?? []).map((m) => ("id" in m && m.id !== undefined ? m.id : "name" in m ? (m.name ?? "") : "")).filter((x) => x !== "");
      } catch {
        /* not json */
      }
      return { reachable, kind: p.id as HttpIdentity["kind"], baseUrl, models };
    }
  }
  return { reachable, kind: "unknown", baseUrl, models: [] };
}
