import fs from "node:fs";
import { it } from "vitest";
import { scanInventory } from "../src/inventory/index.js";
import { findCliAgents } from "../src/agents.js";
// Scratch inspection script: writes its report to the file named by OUT, so it only runs when OUT is set.
it.skipIf(!process.env.OUT)("smoke", async () => {
  const found = (await findCliAgents()).filter(a => ["claude-code","opencode","codex","gemini-cli"].includes(a.id));
  const r = await scanInventory({ skip: ["runtimes","disk","machine","configs"], installedApps: found.map(a=>({id:a.id,name:a.name,path:a.path})) });
  fs.writeFileSync(process.env.OUT!, JSON.stringify(r.apps.map(a=>({id:a.appId,v:a.version,prov:a.providers.slice(0,8),n:a.modelCount,sample:a.models.slice(0,4).map(m=>m.id),eff:a.effortLevels,src:a.effortSource,def:a.defaultModel,defEff:a.defaultEffort,w:a.warnings})),null,1));
}, 120000);
