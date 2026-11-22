/**
 * Real check of the application benchmark runner on THIS machine, outside the server (no server start, so no agent is connected at start-up):
 *   npx tsx scripts/bench_app_check.ts                 preview only: classifies the agents, calls nothing
 *   npx tsx scripts/bench_app_check.ts run <agentId>   sends the 3 tiny read-only prompts to ONE agent (it counts against that agent's allowance)
 * The runner never uses a terminal, so no sign-in menu or web page can open; BROWSER is also set to a command that does nothing.
 */
import { agentEnv } from "../packages/server/src/agents.js";
import { defaultRunnerDeps } from "../packages/server/src/benchmarks/routes.js";
import { planRun, runBenchmarks, RunBodySchema } from "../packages/server/src/benchmarks/runner.js";
import { installedAgents } from "../packages/server/src/router/transports.js";

const [mode, agentId] = process.argv.slice(2);
Object.assign(process.env, { BROWSER: agentEnv().BROWSER ?? "" });

// Only the CLI branch of the real dependencies is used, and it needs neither the app nor the context.
const deps = defaultRunnerDeps({} as never, {} as never);
const agents = await installedAgents();
console.log("installed agents:", agents.map((a) => a.id).join(", "));

if (mode !== "run") {
  const body = RunBodySchema.parse({ targets: agents.map((a) => ({ kind: "cli", agentId: a.id })), dryRun: true, maxCalls: 30 });
  const { plan } = await planRun(body, deps);
  for (const p of plan) console.log(`  ${p.label.padEnd(28)} cost=${p.cost.padEnd(6)} ${p.decision.padEnd(5)} ${p.reason}`);
  console.log("preview only: nothing was called");
} else {
  if (agentId === undefined) throw new Error("name one agent id");
  const recorded: unknown[] = [];
  const body = RunBodySchema.parse({ targets: [{ kind: "cli", agentId, confirmPaid: true }], dryRun: false, maxCalls: 3, maxTokens: 64 });
  const report = await runBenchmarks(body, { ...deps, record: (o) => { recorded.push(o); return o; } });
  for (const r of report.results) {
    console.log(`${r.label}: ${r.decision} (${r.reason || "ok"}) passed ${r.passed}/${r.results.length}, median ${r.medianLatencyMs ?? "-"} ms`);
    for (const c of r.results) console.log(`   ${c.prompt}: success=${c.success} sane=${c.sane} ${c.latencyMs} ms${c.errorClass !== "none" ? " error=" + c.errorClass : ""}${c.note ? " (" + c.note.slice(0, 120) + ")" : ""}`);
  }
  console.log("outcomes that would be recorded:", recorded.length);
}
