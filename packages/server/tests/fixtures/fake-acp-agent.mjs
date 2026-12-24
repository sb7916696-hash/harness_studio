// A stand-in ACP agent for tests: speaks the protocol over stdin/stdout, tries a tool of its own
// on the first prompt (to check Harness-Studio refuses it), and answers with Harness-Studio commands.
import readline from "node:readline";
import fs from "node:fs";
// The log file: an argument (agents get a filtered environment), else the variable.
const log = process.argv[2] ?? process.env.FAKE_ACP_LOG;
let next = 1000;
const waiting = new Map();
let prompts = 0;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const ask = (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); send({ id, method, params }); });
const say = (sessionId, text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const think = (sessionId, text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } } });
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) { waiting.get(m.id)?.(m.result); waiting.delete(m.id); return; }
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "s1", models: { availableModels: [{ modelId: "fake-model" }], currentModelId: "fake-model" } } });
  if (m.method === "session/set_mode" || m.method === "session/set_model") return send({ id: m.id, result: {} });
  if (m.method === "session/prompt") {
    prompts++;
    const text = m.params.prompt[0].text;
    if (log) fs.appendFileSync(log, JSON.stringify({ prompt: prompts, pid: process.pid, text }) + "\n");
    // A long reply that arrives in pieces with no thought in between (a model writing whole files inside commands).
    if (text.includes("SLOW REPLY")) {
      for (let i = 0; i < 8; i++) {
        say("s1", "piece " + i + ". ");
        await new Promise((r) => setTimeout(r, 120));
      }
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    // A model that uses its own write tool whatever it is told (OpenCode's free models did): the request carries the diff.
    if (text.includes("OWN WRITE TOOL")) {
      const path = m.params.prompt[0].text.includes("OUTSIDE") ? "../outside.txt" : "notes.txt";
      const r = await ask("session/request_permission", { sessionId: "s1", toolCall: { title: path, kind: "edit", rawInput: { filepath: path }, content: [{ type: "diff", path, oldText: "", newText: "hello\n" }] }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] });
      if (log) fs.appendFileSync(log, JSON.stringify({ permission: r?.outcome?.optionId }) + "\n");
      say("s1", "The write was rejected. Let me retry.");
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    // Ends its turn with reasoning only (a model whose own command was refused did this), with or without a command in it.
    if (text.includes("THOUGHTS ONLY")) {
      think("s1", "I need to write the files. Let me write them." + (text.includes("WITH COMMAND") ? '\n<tool_call>{"name": "Bash", "arguments": {"command": "ls"}}</tool_call>' : ""));
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    think("s1", "Planning the change. ");
    if (prompts === 1) {
      // Tries to run a command itself: Harness-Studio must refuse it.
      const r = await ask("session/request_permission", { sessionId: "s1", toolCall: { title: "rm -rf old", kind: "execute" }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] });
      if (log) fs.appendFileSync(log, JSON.stringify({ permission: r?.outcome?.optionId }) + "\n");
      say("s1", 'Clearing the folder.\n<tool_call>{"name": "Bash", "arguments": {"command": "rm -rf old"}}</tool_call>');
    } else {
      say("s1", "Done: the folder is cleared.");
    }
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  send({ id: m.id, error: { code: -32601, message: "no" } });
});
