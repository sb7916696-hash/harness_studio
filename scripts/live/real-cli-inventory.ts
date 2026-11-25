/** Read-only: which agent CLIs are installed here (path + --version). Sends no prompt. */
import { CLI_AGENTS, agentFile, discoverUnknownAgents } from "../../packages/server/src/agents.js";
import { textOf } from "../../packages/server/src/model-pool.js";
await discoverUnknownAgents();
for (const def of CLI_AGENTS) {
  const file = def.acp?.file ?? (await agentFile(def));
  let version = "";
  if (file !== null) version = (await textOf(file, ["--version"], 20_000).catch(() => "")).trim().split("\n")[0]!.slice(0, 80);
  console.log(JSON.stringify({ id: def.id, name: def.name, file, version, acp: def.acp?.args ?? null }));
}
process.exit(0);
