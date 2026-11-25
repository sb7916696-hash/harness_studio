/**
 * Pointing a CLI agent at a local OpenAI-compatible endpoint (the free local models) with the connector layer's endpoint injection.
 *
 *  - the flags, variables and config come only from the CLI's own help text (connectors/endpoint-injection.ts);
 *  - generated files are written ONLY inside the given harness sandbox directory (a path that escapes it is refused, never written);
 *  - `env` and `args` are merged into the run (`RunContext.env` / `extraArgs`);
 *  - "uses the local model" is claimed ONLY when the endpoint's own request counter moved during the run. Setting variables is not proof:
 *    a CLI may ignore them (conventional variables are low confidence by design).
 */
import fs from "node:fs";
import path from "node:path";
import { deriveEndpointInjection, discoverCli, runPlan, type ConnectorDeps, type InjectionPlan, type PlanRun, type RunContext, type Target } from "../connectors/index.js";

export interface LocalEndpoint {
  /** e.g. http://127.0.0.1:11434/v1 */
  baseUrl: string;
  model?: string;
  apiKey?: string;
  /** How many requests the endpoint has served so far (its own counter). */
  hits: () => number | Promise<number>;
}

export interface PreparedInjection {
  plan: InjectionPlan;
  written: string[];
  /** Files the plan wanted outside the sandbox: not written. */
  refused: string[];
}

const inside = (root: string, file: string): boolean => {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** The injection for a CLI's help text; its files are written inside `sandboxDir` only. */
export function prepareInjection(help: string, ep: Pick<LocalEndpoint, "baseUrl" | "model" | "apiKey">, sandboxDir: string): PreparedInjection {
  const plan = deriveEndpointInjection({ help, baseUrl: ep.baseUrl, sandboxDir: sandboxDir.replace(/\\/g, "/"), ...(ep.model !== undefined ? { model: ep.model } : {}), ...(ep.apiKey !== undefined ? { apiKey: ep.apiKey } : {}) });
  const written: string[] = [];
  const refused: string[] = [];
  for (const f of plan.files) {
    if (!inside(sandboxDir, f.path)) {
      refused.push(f.path);
      continue;
    }
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    fs.writeFileSync(f.path, f.content);
    written.push(f.path);
  }
  return { plan, written, refused };
}

export interface LocalRun {
  run: PlanRun;
  injection: InjectionPlan;
  /** true only when the endpoint's counter moved during the run. */
  usesLocalModel: boolean;
  hitsBefore: number;
  hitsAfter: number;
  note: string;
}

/** Probes the CLI, injects the endpoint, runs the plan, and says honestly whether the local endpoint was really used. */
export async function runWithLocalEndpoint(target: Target, deps: ConnectorDeps, ep: LocalEndpoint, sandboxDir: string, ctx: Omit<RunContext, "env" | "extraArgs"> & { env?: Record<string, string> }): Promise<LocalRun> {
  const d = await discoverCli(target, deps, null, { pty: "never" });
  const help = [d.evidence.basics?.help ?? "", ...Object.values(d.evidence.basics?.subHelpText ?? {})].join("\n");
  const prep = prepareInjection(help, ep, sandboxDir);
  const hitsBefore = await ep.hits();
  const run = await runPlan(d.evidence.target, d.plan, { ...ctx, env: { ...(ctx.env ?? {}), ...prep.plan.env }, extraArgs: prep.plan.args }, deps, d.profile);
  const hitsAfter = await ep.hits();
  const moved = hitsAfter > hitsBefore;
  const note = moved
    ? "the local endpoint served " + (hitsAfter - hitsBefore) + " request(s) during the run (" + prep.plan.via + ", " + prep.plan.confidence + ")"
    : "the local endpoint's counter did not move: NOT claimed as using the local model" + (prep.plan.confidence === "conventional" ? " (only conventional variables could be set)" : "");
  return { run, injection: prep.plan, usesLocalModel: moved, hitsBefore, hitsAfter, note };
}
