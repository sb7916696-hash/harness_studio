// A stand-in ACP agent that records every method it is sent and the isolation environment it got.
import readline from "node:readline";
import fs from "node:fs";
const log = process.argv[2] ?? process.env.FAKE_ACP_LOG;
const note = (o) => log && fs.appendFileSync(log, JSON.stringify(o) + "\n");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
note({ env: { TEMP: process.env.TEMP, OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) return;
  note({ method: m.method });
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "fresh-1" } });
  if (m.method === "session/set_mode" || m.method === "session/set_model") return send({ id: m.id, result: {} });
  if (m.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "fresh-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  send({ id: m.id, error: { code: -32601, message: "no" } });
});
