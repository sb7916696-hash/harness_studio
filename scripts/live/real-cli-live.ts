/**
 * REAL agent CLI through the harness's own connection ladder (Connections.connect), in process, no server started.
 *   npx tsx scripts/live/real-cli-live.ts <agentId> [--keep-env]
 * One agent per run. The ladder's proof IS the one tiny real prompt (a throw-away sandbox, "create probe.txt").
 * API-key/token variables are removed from this process (except with --keep-env, used for Codex whose own config names its provider).
 * Never signs in, never stores or types a secret. Result JSON: docs/engineering/live/data/real-cli/<agentId>.json
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const argv = process.argv.slice(2);
const agentId = argv.find((a) => !a.startsWith("--"))!;
if (!argv.includes("--keep-env")) for (const k of Object.keys(process.env)) if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k) || /^ANTHROPIC_/i.test(k)) delete process.env[k];
const root = fs.mkdtempSync(path.join(os.tmpdir(), "realcli-"));
process.env.HARNESS_SANDBOX_DIR = path.join(root, "sandboxes");
process.env.HARNESS_SNAPSHOT_DIR = path.join(root, "snapshots");
process.env.HARNESS_NO_OPEN = "1";
const evidence = path.resolve("docs/engineering/live/data/real-cli");
fs.mkdirSync(evidence, { recursive: true });
process.env.THEVEL_ACP_LOG = path.join(evidence, agentId + ".acp.log");
fs.rmSync(process.env.THEVEL_ACP_LOG, { force: true });
const { Connections } = await import("../../packages/server/src/router/connect.js");
const { CLI_AGENTS, agentFile, discoverUnknownAgents } = await import("../../packages/server/src/agents.js");
const { profileStoreAt } = await import("../../packages/server/src/router/connector-bridge.js");
const { resolveLocalEndpoint, stackConfigText } = await import("../../packages/server/src/router/local-endpoint.js");
const { textOf } = await import("../../packages/server/src/model-pool.js");
await discoverUnknownAgents();
const def = CLI_AGENTS.find((d) => d.id === agentId);
if (def === undefined) throw new Error("unknown agent " + agentId);
const file = def.acp?.file ?? (await agentFile(def));
if (file === null) throw new Error("not installed");
// OpenCode: its own free Zen models only (the user's key could reach paid ones).
let opencodeFree: string[] = [];
if (agentId === "opencode") {
  const list = await textOf(file, ["models"], 60_000).catch(() => "");
  opencodeFree = list.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^opencode\/.*-free$/.test(s));
}
const conns = new Connections(null, {
  probeModel: (id) => (id === "opencode" ? (opencodeFree.find((m) => /flash/.test(m)) ?? opencodeFree[0] ?? "opencode/big-pickle") : null),
  probeModels: (id) => (id === "opencode" ? opencodeFree.slice(0, 3) : []),
  localEndpoint: () => resolveLocalEndpoint({ configText: () => stackConfigText() }),
  unknownCli: { target: (a: { id: string; command?: string }, d: { commands: string[] } | undefined) => (a.command !== undefined ? { command: a.command } : d?.commands[0] !== undefined ? { command: d.commands[0] } : null), profiles: profileStoreAt(path.join(root, "data")) },
});
const t0 = Date.now();
const conn = await conns.connect({ id: agentId, name: def.name, ready: true, version: "?" }, { force: true });
const out = { agentId, name: def.name, file, wallMs: Date.now() - t0, at: new Date().toISOString(), opencodeFreeModels: opencodeFree.length, conn };
fs.writeFileSync(path.join(evidence, agentId + ".json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ state: conn.state, blocked: conn.blocked, transport: conn.transport, way: conn.way?.id, model: conn.answeredModel, wallMs: out.wallMs, note: conn.note.slice(0, 400), tried: conn.tried.map((t) => ({ w: t.way, t: t.transport, ok: t.ok, ms: t.ms, e: (t.error ?? "").slice(0, 200) })), localModel: conn.localModel }, null, 1));
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* agent may still hold it */ }
process.exit(0);
