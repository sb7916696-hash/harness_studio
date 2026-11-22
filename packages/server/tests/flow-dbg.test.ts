import { it } from "vitest";
import os from "node:os";
import path from "node:path";
import { startFlow, agentTasks } from "./fixtures/flow-kit.js";
it("dbg", async () => {
  const out = path.join(os.tmpdir(), "zzz-evil", "evil.txt");
  const f = await startFlow({ brain: "off", agents: [{ id: "codex", model: "a-1", tier: "balanced", mode: "escape", env: { FAKE_AGENT_ESCAPE: out } }] });
  const id = await f.newSession({ mode: "bypass" });
  await f.post("/api/sessions/" + id + "/messages", { content: "create a file named hello.txt containing the word hello" });
  await new Promise((r) => setTimeout(r, 8000));
  const d = (await f.get("/api/sessions/" + id)).raw;
  console.log("DBG", d.slice(0, 2500));
  console.log("DBGLOG", JSON.stringify(f.logs));
  console.log("TASKS", agentTasks(f).length, JSON.stringify(agentTasks(f).map(t=>t.task.slice(-300))));
  await f.post("/api/sessions/" + id + "/abort", {});
  await f.stop();
}, 60000);
