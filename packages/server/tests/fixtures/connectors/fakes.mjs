// Synthetic test bed for the generic connector layer: one script, many behaviours ("kinds"),
// each run as a REAL child process. The kind is the first argument (--fake=<kind>); everything
// after it is the fake CLI's own command line. The connector layer never sees the kind: it only
// sees help text, handshakes and behaviour, exactly as it would with an unknown real CLI.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const rawKind = String(process.argv[2] ?? "").replace(/^--fake=/, "");
// "<kind>-call": same behaviour, but the model's reply is a fixed <tool_call> (a stand-in model that does the task), so the router-level streams can be tested end to end.
const asCall = rawKind.endsWith("-call");
const kind = rawKind.replace(/-call$/, "");
const rest = process.argv.slice(3);
const has = (f) => rest.includes(f);
const val = (...flags) => {
  for (const f of flags) {
    const i = rest.indexOf(f);
    if (i >= 0 && i + 1 < rest.length) return rest[i + 1];
  }
  return null;
};
const out = (s) => process.stdout.write(s + "\n");
const err = (s) => process.stderr.write(s + "\n");
const CALL_REPLY = '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>';
const answer = (p) => (asCall ? CALL_REPLY : "FAKE-ANSWER: " + p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (has("--version") || has("-V")) {
  out("fake-" + kind + " 1.2.3");
  process.exit(0);
}

const HELP = {
  acp: `fake acp agent\n\nUsage: fake [command]\n\nCommands:\n  acp        Run as an Agent Client Protocol agent over stdio\n  help       Show help\n\nOptions:\n  --version  Print version\n`,
  mcp: `fake mcp tool server\n\nUsage: fake [command]\n\nCommands:\n  mcp        Run as an MCP server over stdio (Model Context Protocol)\n\nOptions:\n  --version  Print version\n`,
  "headless-text": `fake headless text cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n  --version              Print version\n`,
  "headless-json": `fake headless json cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>        Run one prompt and print the answer\n  --output-format <format>    Output format: text, json or stream-json\n  --version                   Print version\n`,
  exec: `fake exec cli\n\nUsage: fake <command>\n\nCommands:\n  exec       Run a prompt non-interactively\n  login      Sign in\n\nOptions:\n  --version  Print version\n`,
  message: `fake aider-like cli\n\nUsage: fake [options]\n\nOptions:\n  -m, --message <text>   Send a single message, apply the edits and exit\n  --yes                  Always say yes to every confirmation\n  --model <name>         Model to use\n`,
  "pty-repl": `Usage: fake\n  interactive session only; start it without arguments in a terminal\n`,
  "repl-ansi": `Usage: fake\n  interactive session only; start it without arguments in a terminal\n`,
  "http-serve": `fake local server cli\n\nUsage: fake <command>\n\nCommands:\n  serve      Start an OpenAI-compatible HTTP server\n\nOptions:\n  --version  Print version\n`,
  "endpoint-env": `fake endpoint-by-environment cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n\nEnvironment:\n  FAKEAI_BASE_URL   base URL of an OpenAI-compatible API\n  FAKEAI_API_KEY    API key for that API\n`,
  "endpoint-config": `fake endpoint-by-config-file cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n  --config <file>        JSON config file with the keys api_base and model\n`,
  approval: `fake approval cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n  --auto-approve         Approve tool use without asking\n`,
  "slow-start": `fake slow starter\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n`,
  "stdin-hang": `fake stdin reader\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt; reads stdin until it ends first\n`,
  login: `fake login-gated cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n`,
  payment: `fake payment-gated cli\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n`,
  "broken-acp": `fake cli with a broken acp mode\n\nUsage: fake [command]\n\nCommands:\n  acp        Run as an Agent Client Protocol agent over stdio\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n`,
  "broken-structured": `fake cli with a broken json mode\n\nUsage: fake [options]\n\nOptions:\n  -p, --print <prompt>        Run one prompt and print the answer\n  --output-format <format>    Output format: text or stream-json\n`,
  silent: ``,
};

if (has("--help") || has("-h") || rest[0] === "help") {
  if (kind === "hang") {
    // The help never ends, and a grandchild is left behind: the probe must time-box and kill the tree.
    const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    try {
      fs.appendFileSync(path.join(os.tmpdir(), "connectors-fake-hang.pids"), String(g.pid) + "\n");
    } catch {
      /* ignore */
    }
    setInterval(() => {}, 1000);
  } else {
    if (kind === "slow-help") await sleep(2500);
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : null;
    if (sub === "exec") out("Usage: fake exec <prompt> [options]\n\nOptions:\n  --json   Print events as JSON lines\n");
    else if (sub === "serve") out("Usage: fake serve [options]\n\nOptions:\n  --port <n>   Port to listen on\n  --host <h>   Host to bind\n");
    else if (sub === "acp") out("Usage: fake acp\n  Speaks the Agent Client Protocol on stdin/stdout.\n");
    else if (sub === "mcp") out("Usage: fake mcp\n  Speaks MCP on stdin/stdout.\n");
    else out((HELP[kind] ?? HELP["headless-text"]).replace(/\n$/, ""));
    process.exit(0);
  }
} else {
  await main();
}

function readLines(onLine) {
  let buf = "";
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim() !== "") onLine(line);
    }
  });
}
const rpc = (o) => out(JSON.stringify({ jsonrpc: "2.0", ...o }));

async function chat(base, prompt) {
  const u = new URL(base.replace(/\/$/, "") + "/chat/completions");
  const body = JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: prompt }] });
  return new Promise((resolve, reject) => {
    const req = http.request(u, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(d).choices[0].message.content);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function main() {
  switch (kind) {
    case "acp": {
      readLines((line) => {
        const m = JSON.parse(line);
        if (m.method === "initialize") rpc({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "1" }, authMethods: [], agentCapabilities: { loadSession: false } } });
        else if (m.method === "session/new") rpc({ id: m.id, result: { sessionId: "s1" } });
        else if (m.method === "session/prompt") {
          const text = (m.params.prompt || []).map((p) => p.text || "").join("");
          rpc({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer(text) } } } });
          rpc({ id: m.id, result: { stopReason: "end_turn" } });
        } else if (m.id !== undefined) rpc({ id: m.id, error: { code: -32601, message: "method not found" } });
      });
      return;
    }
    case "mcp": {
      readLines((line) => {
        const m = JSON.parse(line);
        if (m.method === "initialize") rpc({ id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1" } } });
        else if (m.method === "tools/list") rpc({ id: m.id, result: { tools: [{ name: "read_note", description: "reads a note", inputSchema: { type: "object" } }, ...(asCall ? [{ name: "ask", description: "answers a prompt", inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } }] : [])] } });
        else if (m.method === "tools/call") rpc({ id: m.id, result: { content: [{ type: "text", text: answer(String(m.params?.arguments?.prompt ?? "")) }] } });
      });
      return;
    }
    case "broken-acp": {
      if (rest[0] === "acp") {
        err("error: acp needs a newer runtime (exit)");
        process.exit(1);
      }
      break;
    }
    case "http-serve": {
      const port = Number(val("--port") ?? 0);
      const server = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
        if (req.url === "/v1/chat/completions" && req.method === "POST") {
          let d = "";
          req.on("data", (c) => (d += c));
          req.on("end", () => {
            const p = JSON.parse(d).messages.at(-1).content;
            res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: answer(p) } }] }));
          });
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
      server.listen(port, "127.0.0.1", () => out("Listening on http://127.0.0.1:" + port));
      return;
    }
    case "pty-repl": {
      if (!process.stdin.isTTY) {
        err("error: this program requires an interactive terminal (stdin is not a tty)");
        process.exit(1);
      }
      const rl = (await import("node:readline")).createInterface({ input: process.stdin, output: process.stdout, terminal: true, prompt: "> " });
      out("fakerepl ready");
      rl.prompt();
      rl.on("line", (l) => {
        if (l.trim() === "") return rl.prompt();
        out("reply: " + answer(l));
        rl.prompt();
      });
      rl.on("close", () => process.exit(0));
      return;
    }
    case "repl-ansi": {
      if (!process.stdin.isTTY) {
        err("error: this program requires an interactive terminal (stdin is not a tty)");
        process.exit(1);
      }
      process.stdin.setRawMode(true);
      process.stdin.setEncoding("utf-8");
      const PROMPT = "\u001b[36m❯\u001b[0m ";
      process.stdout.write("\u001b[?2004h\u001b[1mfake ansi repl\u001b[0m\n" + PROMPT);
      let buf = "";
      process.stdin.on("data", async (d) => {
        if (d.includes("\u0004") || d.includes("\u0003")) process.exit(0);
        buf += d;
        if (!buf.includes("\r")) return;
        const text = buf.replace(/\u001b\[20[01]~/g, "").replace(/\r/g, "").trim();
        buf = "";
        const frames = ["⠋", "⠙", "⠹", "⠸"];
        for (let i = 0; i < 6; i++) {
          process.stdout.write("\r\u001b[33m" + frames[i % 4] + " thinking\u001b[0m");
          await sleep(100);
        }
        process.stdout.write("\r\u001b[2K\u001b[32mreply: " + answer(text) + "\u001b[0m\n" + PROMPT);
      });
      return;
    }
    default:
      break;
  }

  // ---- one-shot kinds -------------------------------------------------------------------------------
  const prompt = kind === "exec" ? (rest[0] === "exec" ? (rest[1] ?? "") : "") : (val("-p", "--print", "-m", "--message") ?? "");
  if (kind === "silent") process.exit(0);
  if (kind === "exec" && rest[0] !== "exec") {
    err("error: unknown command");
    process.exit(2);
  }
  if (prompt === "") {
    err("error: no prompt given");
    process.exit(2);
  }
  switch (kind) {
    case "headless-json":
    case "broken-structured": {
      const fmt = val("--output-format");
      if (kind === "broken-structured" && fmt !== null && fmt !== "text") {
        out("<<garbage not json>>");
        err("internal error in json encoder");
        process.exit(1);
      }
      if (fmt === "stream-json") {
        out(JSON.stringify({ type: "system", subtype: "init" }));
        out(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "thinking" }] } }));
        out(JSON.stringify({ type: "result", result: answer(prompt) }));
      } else if (fmt === "json") out(JSON.stringify({ result: answer(prompt), session_id: "x" }));
      else out(answer(prompt));
      return;
    }
    case "exec": {
      if (has("--json")) {
        out(JSON.stringify({ type: "thread.started" }));
        out(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "working" } }));
        out(JSON.stringify({ type: "turn.completed", result: answer(prompt) }));
      } else out(answer(prompt));
      return;
    }
    case "message":
      out("Aider-like v0.1 (fake)\nModel: fake\n");
      out(answer(prompt));
      return;
    case "endpoint-env": {
      const base = process.env.FAKEAI_BASE_URL;
      if (!base) {
        err("error: no model endpoint configured");
        process.exit(1);
      }
      out(await chat(base, prompt));
      return;
    }
    case "endpoint-config": {
      const f = val("--config");
      if (!f) {
        err("error: no config file given and no default config found");
        process.exit(1);
      }
      const cfg = JSON.parse(fs.readFileSync(f, "utf-8"));
      out(await chat(cfg.api_base, prompt));
      return;
    }
    case "approval":
      if (!has("--auto-approve")) {
        err("approval required: the agent wants to run a tool. re-run with --auto-approve to allow it");
        process.exit(2);
      }
      out(answer(prompt));
      return;
    case "slow-start":
      await sleep(1500);
      out(answer(prompt));
      return;
    case "stdin-hang": {
      await new Promise((r) => {
        process.stdin.on("end", r);
        process.stdin.resume();
      });
      out(answer(prompt));
      return;
    }
    case "login":
      err("Error: not logged in. Run `fake login` to sign in.");
      process.exit(1);
      return;
    case "payment":
      err("Error 402: payment required - insufficient credits. Upgrade your plan.");
      process.exit(1);
      return;
    default:
      out(answer(prompt));
  }
}
