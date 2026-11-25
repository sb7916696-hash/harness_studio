// Replays a recorded ACP transcript (tests/fixtures/acp/*.log, written by AcpClient with THEVEL_ACP_LOG):
// each request gets the recorded response with the same id when that line is intact JSON. REPLAY_SESSION_NEW,
// when set, replaces the session/new result (the recordings cut long lines).
import fs from "node:fs";
import readline from "node:readline";
const recorded = new Map();
for (const line of fs.readFileSync(process.env.REPLAY_LOG, "utf8").split("\n")) {
  if (line === "" || line.startsWith(">> ")) continue;
  try {
    const m = JSON.parse(line);
    if (m.id !== undefined && m.method === undefined) recorded.set(m.id, m);
  } catch { /* cut line */ }
}
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined) return;
  if (m.method === "session/new" && process.env.REPLAY_SESSION_NEW) return send({ id: m.id, result: JSON.parse(process.env.REPLAY_SESSION_NEW) });
  const r = recorded.get(m.method === "initialize" ? 1 : 2);
  if (m.method === "session/set_mode" || m.method === "session/set_config_option") return send({ id: m.id, result: {} });
  if (r === undefined) return send({ id: m.id, error: { code: -32601, message: "not recorded" } });
  send(r.error !== undefined ? { id: m.id, error: r.error } : { id: m.id, result: r.result });
});
