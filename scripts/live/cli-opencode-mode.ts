/**
 * D-1 check, no prompt sent: does this OpenCode list the "vel-brain" agent (from the lean config) as a mode,
 * and does switching to it work?   npx vite-node scripts/live/cli-opencode-mode.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
for (const k of Object.keys(process.env)) if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k) || /^ANTHROPIC_/i.test(k)) delete process.env[k];
const { acpCommand, agentEnv, OPENCODE_BRAIN_AGENT } = await import("../../packages/server/src/agents.js");
const { AcpClient } = await import("../../packages/server/src/acp.js");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocm-"));
const client = new AcpClient(await acpCommand("opencode"), cwd, "read");
await client.start({ ...agentEnv("opencode", cwd) });
console.log("modes:", JSON.stringify(client.modes));
console.log("set vel-brain:", await client.setMode(OPENCODE_BRAIN_AGENT));
console.log("set plan:", await client.setMode("plan"));
await client.close().catch(() => undefined);
process.exit(0);
