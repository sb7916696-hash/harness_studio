/**
 * Real check of the application benchmark runner on THIS machine, outside the server (no server start, so no agent is connected at start-up):
 *   npx tsx scripts/bench_app_check.ts                 preview only: classifies the agents, calls nothing
 *   npx tsx scripts/bench_app_check.ts run <agentId>   sends the 3 tiny read-only prompts to ONE agent (it counts against that agent's allowance)
 *   npx tsx scripts/bench_app_check.ts internal        Phase 7 internal suite with the ORACLE (fake) agent: proves the task suite, the isolated
 *                                                      repositories and the graders work end to end. No model, no quota. Real application runs go through
 *                                                      POST /api/benchmarks/internal/run (dry run by default, confirmPaid for quota or priced apps).
 * The runner never uses a terminal, so no sign-in menu or web page can open; BROWSER is also set to a command that does nothing.
 */
import { agentEnv } from "../packages/server/src/agents.js";
import { defaultRunnerDeps } from "../packages/server/src/benchmarks/routes.js";
import { planRun, runBenchmarks, RunBodySchema } from "../packages/server/src/benchmarks/runner.js";
import { installedAgents } from "../packages/server/src/router/transports.js";

const [mode, agentId] = process.argv.slice(2);

if (mode === "internal") {
  const { oracleAgent, runInternalSuite } = await import("../packages/server/src/benchmarks/internal.js");
  const combo = { application: "oracle", provider: "fake", model: "reference-patch", via: "direct", cost: "local" as const };
  const report = await runInternalSuite({ combos: [combo, { ...combo, model: "does-nothing" }], dryRun: false, agentFor: (c) => oracleAgent({ behaviour: () => (c.model === "does-nothing" ? "noop" : "solve") }) });
  for (const r of report.results) console.log(r.combo.padEnd(44), r.taskId.padEnd(24), r.pass ? "PASS" : "FAIL", "build=" + r.buildOk, "tests=" + r.testsOk, r.durationMs + " ms", r.gradeNotes.join("; ").slice(0, 90));
  for (const s of report.summaries) console.log(s.label, "pass=" + s.passRate, "failure=" + s.failureRate, "stability=" + s.stabilityRate, "medianDuration=" + s.medianDurationMs + " ms");
  process.exit(0);
}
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
