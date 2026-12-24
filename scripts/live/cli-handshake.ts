/**
 * Read-only diagnosis of every CLI agent Harness-Studio finds: where it is, what flags its own help gives
 * (the ways Harness-Studio would try), and whether its ACP server answers `initialize` + `session/new`.
 * NO PROMPT IS SENT (nothing spends quota); API-key and token variables are removed from this process.
 *   npx vite-node scripts/live/cli-handshake.ts [agentId ...]
 * Raw protocol lines go to $CLI_HANDSHAKE_OUT (default: OS temp/cli-handshake) as <id>.acp.log.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
for (const k of Object.keys(process.env)) if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k) || /^ANTHROPIC_/i.test(k)) delete process.env[k];
const { CLI_AGENTS, acpCommand, agentFile, agentEnv, discoverUnknownAgents, unwrapShim } = await import("../../packages/server/src/agents.js");
const { AcpClient } = await import("../../packages/server/src/acp.js");
const { waysFromHelp } = await import("../../packages/server/src/router/connect.js");
const { textOf } = await import("../../packages/server/src/model-pool.js");

const out = process.env.CLI_HANDSHAKE_OUT ?? path.join(os.tmpdir(), "cli-handshake");
fs.mkdirSync(out, { recursive: true });
const only = process.argv.slice(2);
await discoverUnknownAgents();
const rows: unknown[] = [];
for (const def of CLI_AGENTS) {
  if (only.length > 0 && !only.includes(def.id)) continue;
  const file = def.acp?.file ?? (await agentFile(def));
  const row: Record<string, unknown> = { id: def.id, name: def.name, file };
  if (file === null) { row.status = "NOT INSTALLED"; rows.push(row); continue; }
  const shell = unwrapShim(file) === null && /\.(cmd|bat)$/i.test(file);
  const help = await textOf(file, def.helpArgs, 30_000).catch(() => "");
  fs.writeFileSync(path.join(out, def.id + ".help.txt"), help);
  row.helpBytes = help.length;
  row.ways = waysFromHelp(def, help, shell).map((w) => w.id);
  if (def.acp !== undefined) {
    row.acpArgs = def.acp.args;
    const log = path.join(out, def.id + ".acp.log");
    fs.rmSync(log, { force: true });
    process.env.THEVEL_ACP_LOG = log;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hs-"));
    const client = new AcpClient(await acpCommand(def.id), cwd, "read");
    const t = Date.now();
    try {
      await client.start({ ...agentEnv(def.id, cwd) });
      row.acp = "HANDSHAKE OK";
      row.models = client.models.length;
      row.currentModel = client.currentModelId;
    } catch (e) {
      row.acp = "FAIL: " + (e as Error).message;
    }
    row.acpMs = Date.now() - t;
    await client.close().catch(() => undefined);
    delete process.env.THEVEL_ACP_LOG;
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* the agent may still hold it */ }
  }
  console.log(JSON.stringify(row));
  rows.push(row);
}
fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(rows, null, 2));
console.log("written", out);
process.exit(0);
