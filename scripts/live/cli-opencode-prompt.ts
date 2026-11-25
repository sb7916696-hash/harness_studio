/**
 * One free-model prompt over OpenCode ACP in a chosen mode, raw log kept:
 *   npx vite-node scripts/live/cli-opencode-prompt.ts <mode|none> [model]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
for (const k of Object.keys(process.env)) if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k) || /^ANTHROPIC_/i.test(k)) delete process.env[k];
const { acpCommand, agentEnv } = await import("../../packages/server/src/agents.js");
const { AcpClient } = await import("../../packages/server/src/acp.js");
const mode = process.argv[2] ?? "vel-brain";
const model = process.argv[3] ?? "opencode/deepseek-v4.1-flash-free";
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocp-"));
process.env.THEVEL_ACP_LOG = path.join(cwd, "acp.log");
const client = new AcpClient(await acpCommand("opencode"), cwd, "read");
await client.start({ ...agentEnv("opencode", cwd), ...(process.env.AGENT_CFG ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { "vel-brain": JSON.parse(process.env.AGENT_CFG) } }) } : {}) });
console.log("model set:", await client.setModel(model));
if (mode !== "none") console.log("mode set:", mode, await client.setMode(mode));
const t = Date.now();
const ac = new AbortController();
setTimeout(() => ac.abort(), 45_000);
try {
  const r = await client.prompt('Reply with exactly one block and nothing else: <tool_call>{"name":"Write","arguments":{"file_path":"probe.txt","content":"ok"}}</tool_call>', ac.signal);
  console.log("stop:", r.stopReason);
} catch (e) { console.log("prompt error:", (e as Error).message); }
console.log("ms", Date.now() - t, "output:", JSON.stringify(client.takeOutput()).slice(0, 600));
console.log("log", process.env.THEVEL_ACP_LOG);
await client.close().catch(() => undefined);
process.exit(0);
