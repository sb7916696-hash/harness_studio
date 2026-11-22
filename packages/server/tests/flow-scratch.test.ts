import { it } from "vitest";
import { startFlow, replyText, lastDecision, verifyWorkspace, agentTasks } from "./fixtures/flow-kit.js";
it("scratch", async () => {
  const f = await startFlow({ brain: "fake", agents: [{ id: "codex", model: "a-1", tier: "balanced", mode: "write" }, { id: "gemini-cli", model: "b-1", tier: "fast", mode: "write" }] });
  const id = await f.newSession();
  const d = await f.turn(id, "create a file named hello.txt containing the word hello");
  console.log("REPLY", replyText(d));
  console.log("THINK", JSON.stringify(d.messages.map(m=>m.blocks.map(b=>b.kind))));
  console.log("DEC", JSON.stringify(lastDecision(f)));
  console.log("VERIFY", JSON.stringify(verifyWorkspace(f.workspace)));
  console.log("OUT", (await f.get("/api/outcomes")).raw);
  console.log("OC", (await f.get("/api/openclaw")).raw);
  console.log(JSON.stringify(f.logs));
  console.log(JSON.stringify(agentTasks(f).map(t=>t.task.slice(0,300))));
  await f.stop();
}, 90000);
