/**
 * Real-application test through the product's own path, ZERO-COST apps only.
 *
 *   npx tsx scripts/live/real-apps.ts [--agent opencode] [--port 4852] [--json out.json]
 *
 * Path: user prompt -> session on router/auto -> router -> application selection -> real coding agent -> reply
 * collection -> harness-owned file writes -> `node --test` verification, in a DISPOSABLE project outside the repo.
 * Then: abort mid-turn, kill the agent's server process, and send another task (reconnection).
 *
 * Cost guard: every *_API_KEY / *_TOKEN / *_SECRET variable and ANTHROPIC_* is removed from this process's environment before
 * the harness is built (so nothing the agents inherit can reach a keyed provider), the router only uses pool models marked
 * access=free, and the script aborts if the proof was answered by a model that is not in that free set.
 * Desktop consent is never touched.
 * Isolated: own data dir, own home dir, own workspace, own port (default 4852). Only paths this script created are removed.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { testRegistry } from "@harness-studio/test-support";
import { VERSION } from "@harness-studio/shared";
import { buildApp } from "../../packages/server/src/app.js";
import { CLI_AGENTS, agentFile } from "../../packages/server/src/agents.js";
import { diffSnapshot, takeSnapshot } from "../../packages/server/src/router/snapshot.js";
import { openCodeServer } from "../../packages/server/src/router/opencode-server.js";
import { MemorySecretStore, Vault } from "../../packages/server/src/vault/vault.js";

const argv = process.argv.slice(2);
const opt = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1]! : d);
const agentId = opt("--agent", "opencode");
const port = Number(opt("--port", "4852"));
const jsonOut = opt("--json", "");
const quick = argv.includes("--quick");

for (const k of Object.keys(process.env)) if (/(_API_KEY|_TOKEN|_SECRET)$/i.test(k) || /^ANTHROPIC_/i.test(k)) delete process.env[k];

interface Row { id: string; name: string; ok: boolean; ms: number; detail: string }
const rows: Row[] = [];
let clock = Date.now();
function stage(id: string, name: string, ok: boolean, detail = ""): boolean {
  const now = Date.now();
  rows.push({ id, name, ok, ms: now - clock, detail });
  console.log((ok ? "PASS " : "FAIL ") + id.padEnd(5) + name.padEnd(62) + String(now - clock).padStart(8) + " ms  " + detail.slice(0, 400));
  clock = now;
  return ok;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-realapps-"));
const dataDir = path.join(root, "data"), userHome = path.join(root, "home"), project = path.join(root, "project");
for (const d of [dataDir, userHome, path.join(root, "snapshots"), path.join(root, "sandboxes"), path.join(project, "src")]) fs.mkdirSync(d, { recursive: true });
process.env.HARNESS_SNAPSHOT_DIR = path.join(root, "snapshots");
process.env.HARNESS_SANDBOX_DIR = path.join(root, "sandboxes");
process.env.HARNESS_NO_OPEN = "1";
fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "tiny", type: "module", scripts: { test: "node --test" } }, null, 2));
fs.writeFileSync(path.join(project, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n");
fs.writeFileSync(path.join(project, "math.test.mjs"), `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, mul } from "./src/math.mjs";\ntest("add", () => assert.equal(add(2, 3), 5));\ntest("mul", () => assert.equal(mul(4, 5), 20));\n`);
const verify = () => {
  const r = spawnSync(process.execPath, ["--test"], { cwd: project, encoding: "utf8", timeout: 60_000, windowsHide: true });
  return { ok: r.status === 0, out: ((r.stdout ?? "") + (r.stderr ?? "")).trim() };
};
const PROMPT = "In this project add an exported function mul(a, b) to src/math.mjs that returns a * b, so the existing test math.test.mjs passes. Do not edit the test file.";

const base = `http://127.0.0.1:${port}`;
const j = async <T,>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const r = await fetch(base + url, { method, headers: body !== undefined ? { "content-type": "application/json" } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const t = await r.text();
  let b: unknown = t;
  try { b = JSON.parse(t); } catch { /* text */ }
  return { status: r.status, body: b as T };
};
interface Detail { id: string; busy: boolean; messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string; toolName?: string }> }> }
async function waitIdle(id: string, ms: number): Promise<Detail> {
  const end = Date.now() + ms;
  for (;;) {
    const d = (await j<Detail>("GET", "/api/sessions/" + id)).body;
    if (!d.busy && d.messages.some((m) => m.role === "assistant")) return d;
    if (Date.now() > end) throw new Error("timeout; last: " + JSON.stringify(d.messages.at(-1)?.blocks.map((b) => b.text ?? b.toolName).join(" ").slice(-300)));
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const reply = (d: Detail) => d.messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks).filter((b) => b.kind === "text").map((b) => b.text ?? "").join("");
const newSession = async () => (await j<{ id: string }>("POST", "/api/sessions", { workspacePath: project, providerId: "router", modelId: "auto", mode: "bypass" })).body.id;

const logs: string[] = [];
const { app, ctx } = buildApp({
  workspaceRoot: project, host: "127.0.0.1", port, version: VERSION,
  vault: new Vault({ dataDir, keyring: new MemorySecretStore("os-keyring"), fileStore: null }),
  registry: testRegistry(), dbPath: path.join(dataDir, "harness.db"), dataDir, userHome, heartbeatMs: 0,
  log: (l, m) => { logs.push(l + ": " + m); },
});
let exitCode = 1;
try {
  await app.listen({ host: "127.0.0.1", port });
  stage("R0", "isolated harness listening on " + base, true, "data=" + dataDir);

  // ---- discovery through the product's own routes ----
  if (!quick) await j("POST", "/api/router/scan");
  let scanApps: Array<{ id: string; name: string; kind: string; status: string }> = [];
  for (let i = 0; i < (quick ? 0 : 120); i++) {
    const v = (await j<{ scan?: { running?: boolean; apps?: typeof scanApps } }>("GET", "/api/router")).body;
    scanApps = v.scan?.apps ?? [];
    if (v.scan?.running === false && scanApps.length > 0) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  stage("R1", "POST /api/router/scan discovers apps", quick || scanApps.length > 0, scanApps.length + " entries: " + scanApps.map((a) => a.id).join(","));
  const inv = quick ? { summary: { headline: "skipped (--quick)" } } : (await j<{ summary?: { headline?: string } }>("GET", "/api/inventory")).body;
  stage("R2", "GET /api/inventory answers", inv.summary !== undefined, inv.summary?.headline ?? "");

  const def = CLI_AGENTS.find((d) => d.id === agentId);
  const file = def === undefined ? null : await agentFile(def);
  if (def === undefined || file === null) { stage("R3", agentId + " installed", false, "not found"); throw new Error("no agent"); }
  stage("R3", agentId + " installed", true, file);

  // Only this agent exists for the router.
  (ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [{ id: agentId, name: def.name, path: file, acp: def.acp !== undefined, ready: true }];
  ctx.modelRouter.setSource({ direct: async () => [], allowPaid: () => false });
  ctx.modelPool.setBudget({ autoVerify: false });
  await ctx.modelPool.refresh([agentId]);
  const all = ctx.modelPool.view().models.filter((m) => m.agentId === agentId && !m.gone);
  const usable = ctx.modelPool.usableModels(agentId, 200);
  const freeSet = new Set(all.filter((m) => m.access === "free").map((m) => m.modelId));
  stage("R4", "model pool: router may use only free models", usable.length > 0 && usable.every((m) => m.access === "free"), `${all.length} listed, ${freeSet.size} free, ${usable.length} usable, non-free usable=${usable.filter((m) => m.access !== "free").length}`);
  await j("PUT", "/api/router", { harnessOwnedWrites: true });

  // ---- connection proof (a small prompt on a FREE model only) ----
  const conn = await ctx.connections.connect({ id: agentId, name: def.name, ready: true, version: "?" }, { force: true });
  stage("R5", "router connects " + agentId + " (proof prompt, free model)", conn.state === "connected", conn.state + " via " + (conn.way?.id ?? "-") + " transport=" + conn.transport + " model=" + conn.answeredModel + (conn.note ? " | " + conn.note.slice(0, 160) : ""));
  if (conn.state !== "connected") throw new Error("not connected");
  console.log("tried: " + JSON.stringify(conn.tried.map((t) => ({ way: t.way, transport: t.transport, ok: t.ok, ms: t.ms, error: (t.error ?? "").slice(0, 200) })), null, 1));
  const answered = (conn.answeredModel ?? "").replace(/\s*\(.*$/, "");
  if (answered !== "" && !freeSet.has(answered) && !freeSet.has("opencode/" + answered)) throw new Error("COST GUARD: proof answered by non-free model " + answered);
  ctx.connections.set(conn);

  // ---- the task ----
  const before = takeSnapshot(project);
  const s1 = await newSession();
  stage("R6", "session on router/auto created", s1 !== undefined, s1);
  const t0 = Date.now();
  const sent = await j("POST", "/api/sessions/" + s1 + "/messages", { content: PROMPT });
  stage("R7", "prompt submitted", sent.status === 202);
  const d = await waitIdle(s1, 8 * 60_000);
  const taskMs = Date.now() - t0;
  const dec = ctx.router.decisions.at(-1);
  stage("R8", "router decision recorded, picked an app", dec !== undefined && dec.picked !== null, "picked=" + dec?.picked + " tried=" + JSON.stringify(dec?.tried.map((t) => t.key + ":" + t.result + (t.detail ? "(" + t.detail.slice(0, 80) + ")" : ""))));
  const pickedModel = (dec?.picked ?? "").split("/").slice(1).join("/");
  if (pickedModel !== "" && !freeSet.has(pickedModel) && !freeSet.has("opencode/" + pickedModel)) console.log("WARNING: picked model not in free set: " + pickedModel);
  const tools = d.messages.flatMap((m) => m.blocks).filter((b) => b.kind === "tool_use").map((b) => b.toolName);
  stage("R9", "harness executed the writes (agent only asked)", tools.some((t) => t === "Write" || t === "Edit"), "tool calls: " + tools.join(","));
  const diff = diffSnapshot(before);
  stage("R10", "snapshot diff: only src/math.mjs modified", JSON.stringify(diff) === JSON.stringify({ added: [], removed: [], modified: ["src/math.mjs"] }), JSON.stringify(diff));
  const v1 = verify();
  stage("R11", "node --test passes on the produced code", v1.ok, v1.ok ? "task wall time " + taskMs + " ms" : v1.out.slice(-300));
  console.log("--- blocks ---\n" + JSON.stringify(d.messages.map((m) => ({ role: m.role, blocks: m.blocks.map((b) => ({ kind: b.kind, tool: b.toolName, text: (b.text ?? "").slice(0, 160), input: JSON.stringify((b as { input?: unknown }).input ?? "").slice(0, 200) })) })), null, 1).slice(0, 3500));
  console.log("--- src/math.mjs ---\n" + fs.readFileSync(path.join(project, "src", "math.mjs"), "utf8") + "--- reply: " + JSON.stringify(reply(d).slice(-200)));

  if (quick) { exitCode = rows.every((r) => r.ok) ? 0 : 1; throw new Error("--quick: stopping after the first task"); }
  // ---- termination: abort a turn mid-flight ----
  const s2 = await newSession();
  await j("POST", "/api/sessions/" + s2 + "/messages", { content: "Write a long essay (2000 words) about the history of the number zero, then add a function div(a,b) to src/math.mjs." });
  await new Promise((r) => setTimeout(r, 4000));
  const busyBefore = (await j<Detail>("GET", "/api/sessions/" + s2)).body.busy;
  const tAbort = Date.now();
  const ab = await j("POST", "/api/sessions/" + s2 + "/abort", {});
  let idleAfter = false;
  for (let i = 0; i < 30 && !idleAfter; i++) { idleAfter = !(await j<Detail>("GET", "/api/sessions/" + s2)).body.busy; if (!idleAfter) await new Promise((r) => setTimeout(r, 500)); }
  stage("R12", "abort mid-turn: session stops being busy", busyBefore && ab.status < 300 && idleAfter, `busyBefore=${busyBefore} abort=${ab.status} idle in ${Date.now() - tAbort} ms`);

  // ---- reconnection: kill the agent's server process, then send another task ----
  if (agentId === "opencode") {
    const ps = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'serve' -and $_.CommandLine -match 'hostname 127.0.0.1' -and $_.CommandLine -match 'opencode' } | Select-Object -ExpandProperty ProcessId";
    const find = () => spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" }).stdout.trim().split(/\s+/).filter(Boolean);
    const listing = () => spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'opencode' -and $_.Name -notmatch 'powershell|bash' } | ForEach-Object { $_.ProcessId.ToString() + ' parent=' + $_.ParentProcessId + ' ' + $_.CommandLine.Substring(0, [Math]::Min(120, $_.CommandLine.Length)) }"], { encoding: "utf8" }).stdout.trim();
    console.log("opencode processes before kill:\n" + listing());
    const pids = find();
    stage("R13", "found the opencode serve process started by the harness", pids.length > 0, "pids=" + pids.join(","));
    for (const p of pids) spawnSync("taskkill", ["/PID", p, "/T", "/F"], { windowsHide: true });
    await new Promise((r) => setTimeout(r, 1500));
    stage("R14", "serve process killed", find().length === 0, "remaining=" + find().join(","));
    console.log("opencode processes after kill:\n" + listing());
    const s3 = await newSession();
    const t3 = Date.now();
    await j("POST", "/api/sessions/" + s3 + "/messages", { content: "Add an exported function sub(a, b) returning a - b to src/math.mjs. Keep the existing functions." });
    const d3 = await waitIdle(s3, 8 * 60_000);
    const src = fs.readFileSync(path.join(project, "src", "math.mjs"), "utf8");
    stage("R15", "after kill: next task reconnects and the harness writes sub()", /sub/.test(src) && /mul/.test(src), `wall ${Date.now() - t3} ms; reply=${JSON.stringify(reply(d3).slice(-120))}`);
    const v2 = verify();
    stage("R16", "node --test still passes after the second task", v2.ok, v2.out.slice(-200));
  }
  exitCode = rows.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  stage("RX", "script error", false, e instanceof Error ? e.message : String(e));
} finally {
  try { openCodeServer.stop(); } catch { /* none */ }
  await app.close().catch(() => undefined);
  if (jsonOut !== "") fs.writeFileSync(jsonOut, JSON.stringify({ rows, logs: logs.slice(-40) }, null, 2));
  fs.rmSync(root, { recursive: true, force: true });
  console.log("\n" + rows.length + " stages, " + rows.filter((r) => r.ok).length + " passed; tail of harness log:\n" + logs.slice(-8).join("\n"));
  process.exit(exitCode);
}
