/**
 * Real agent CLIs against a LOCAL model server only (zero cost): llama-server serving BotPsy on 127.0.0.1:<port>.
 *
 *   llama-server -m D:/models/botpsy-0.8b/botpsy-0.8b-q8_0.gguf --host 127.0.0.1 --port 8091 -c 8192 --alias botpsy
 *   npx tsx scripts/live/local-model.ts [--port 8091] [--json out.json]
 *
 * L1 llama-server answers on its OpenAI endpoint.
 * L2 Aider (real app, headless CLI) through the harness's own transport (`runHeadless`, transports.ts) in a DISPOSABLE project:
 *    task -> agent edits the file -> `node --test` verifies; timing recorded.
 * L3 abort: the same transport is aborted mid-run; the agent process tree must be gone.
 * L4 OpenCode's own server transport (`askOpenCode`, LOCAL-HTTP, all of OpenCode's tools off) pointed at the local server through
 *    OPENCODE_CONFIG_CONTENT (an inline provider "llama"): reply collected, the <tool_call> parsed, the harness applies the write.
 *
 * Cost guard: every *_API_KEY / *_TOKEN / *_SECRET variable and ANTHROPIC_* is removed first; the only endpoint configured is
 * http://127.0.0.1:<port>/v1, and the script refuses to start unless that server answers. No desktop window is touched.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askOpenCode } from "../../packages/server/src/router/opencode-server.js";
import { openCodeServer } from "../../packages/server/src/router/opencode-server.js";
import { parseReply } from "../../packages/server/src/router/cli-text.js";
import { runHeadless, type Chunk } from "../../packages/server/src/router/transports.js";

const argv = process.argv.slice(2);
const opt = (n: string, d: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1]! : d);
const port = Number(opt("--port", "8091"));
const jsonOut = opt("--json", "");
const base = `http://127.0.0.1:${port}/v1`;
for (const k of Object.keys(process.env)) if (/(_API_KEY|_TOKEN|_SECRET)$/i.test(k) || /^ANTHROPIC_/i.test(k)) delete process.env[k];
process.env.OPENAI_API_KEY = "none";
process.env.OPENAI_API_BASE = base;
process.env.BROWSER = "true";
process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ $schema: "https://opencode.ai/config.json", provider: { llama: { npm: "@ai-sdk/openai-compatible", name: "local llama-server", options: { baseURL: base, apiKey: "none" }, models: { botpsy: { name: "botpsy", tool_call: false, limit: { context: 8192, output: 2048 } } } } } });

interface Row { id: string; name: string; ok: boolean; ms: number; detail: string }
const rows: Row[] = [];
let clock = Date.now();
function stage(id: string, name: string, ok: boolean, detail = ""): boolean {
  const now = Date.now();
  rows.push({ id, name, ok, ms: now - clock, detail });
  console.log((ok ? "PASS " : "FAIL ") + id.padEnd(5) + name.padEnd(64) + String(now - clock).padStart(8) + " ms  " + detail.slice(0, 400));
  clock = now;
  return ok;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "thevel-localmodel-"));
function project(name: string): string {
  const p = path.join(root, name);
  fs.mkdirSync(path.join(p, "src"), { recursive: true });
  fs.writeFileSync(path.join(p, "package.json"), JSON.stringify({ name: "tiny", type: "module" }));
  fs.writeFileSync(path.join(p, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n");
  fs.writeFileSync(path.join(p, "math.test.mjs"), `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, mul } from "./src/math.mjs";\ntest("add", () => assert.equal(add(2, 3), 5));\ntest("mul", () => assert.equal(mul(4, 5), 20));\n`);
  return p;
}
const verify = (cwd: string) => {
  const r = spawnSync(process.execPath, ["--test"], { cwd, encoding: "utf8", timeout: 60_000, windowsHide: true });
  return { ok: r.status === 0, out: ((r.stdout ?? "") + (r.stderr ?? "")).trim() };
};
const aiderProcs = () => spawnSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'aider' -and $_.CommandLine -match 'botpsy' -and $_.Name -notmatch 'powershell|bash' } | Measure-Object).Count"], { encoding: "utf8" }).stdout.trim();

let exitCode = 1;
try {
  const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.text()).catch((e: unknown) => "down: " + String(e));
  stage("L1", "llama-server (BotPsy) healthy on 127.0.0.1:" + port, /"ok"/.test(health), health.slice(0, 100));
  if (!/"ok"/.test(health)) throw new Error("no local server");

  // L2: Aider through the harness's headless transport.
  const p2 = project("aider");
  const t2 = Date.now();
  let text = "";
  let code: number | null = null;
  for await (const c of runHeadless({
    agentId: "aider", model: null, access: "write", way: { args: ["--message", "{prompt}", "--yes-always", "--no-auto-commits"], inline: true }, cwd: p2, signal: new AbortController().signal,
    task: "Add an exported function mul(a, b) that returns a * b to src/math.mjs.",
    extraArgs: ["--model", "openai/botpsy", "--no-git", "--no-show-model-warnings", "--no-check-update", "--no-analytics", "--no-gitignore", "--edit-format", "whole", "src/math.mjs"],
  })) {
    const ch = c as Chunk;
    if (ch.type === "text") text += ch.text;
    if (ch.type === "exit") code = ch.code;
  }
  const v2 = verify(p2);
  stage("L2", "Aider via runHeadless + local BotPsy: edit made, node --test passes", code === 0 && v2.ok && /mul/.test(fs.readFileSync(path.join(p2, "src", "math.mjs"), "utf8")), `exit=${code} wall=${Date.now() - t2} ms tail=${JSON.stringify(text.slice(-120))}`);

  // L3: abort mid-run.
  const p3 = project("aider-abort");
  const ac = new AbortController();
  const t3 = Date.now();
  const run = (async () => { let c2: number | null | undefined; for await (const c of runHeadless({ agentId: "aider", model: null, access: "write", way: { args: ["--message", "{prompt}", "--yes-always", "--no-auto-commits"], inline: true }, cwd: p3, signal: ac.signal, task: "Write a 3000 word essay as a comment block at the top of src/math.mjs, then add mul(a, b).", extraArgs: ["--model", "openai/botpsy", "--no-git", "--no-show-model-warnings", "--no-check-update", "--no-analytics", "--no-gitignore", "--edit-format", "whole", "src/math.mjs"] })) { if ((c as Chunk).type === "exit") c2 = (c as { code: number | null }).code; } return c2; })();
  await new Promise((r) => setTimeout(r, 8000));
  const before = aiderProcs();
  ac.abort();
  const exited = await Promise.race([run.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 20_000))]);
  await new Promise((r) => setTimeout(r, 1500));
  const after = aiderProcs();
  stage("L3", "abort mid-run ends the Aider process tree", exited && Number(before) > 0 && after === "0", `aider processes before abort=${before}, after=${after}, stream ended=${exited}, ${Date.now() - t3} ms`);

  // L4: OpenCode's server transport (tools off) against the local model.
  const p4 = project("opencode");
  const t4 = Date.now();
  const system = "You are the brain inside Harness-Studio, a coding harness. Reply with commands for Harness-Studio, each on its own line, exactly like: <tool_call>{\"name\": \"Write\", \"arguments\": {\"file_path\": \"a.js\", \"content\": \"...\"}}</tool_call>. Do not use any tool of your own.";
  const hung = Symbol("hung");
  const replyOrHung = await Promise.race([askOpenCode({ modelId: "llama/botpsy", system, text: "Task: write src/math.mjs so it exports add(a, b) returning a + b AND mul(a, b) returning a * b. Reply with one Write command holding the whole file.", directory: p4, structured: false, signal: AbortSignal.timeout(240_000), timeoutMs: 240_000 }).catch((e: unknown) => ({ error: { name: "throw", message: String(e) }, text: "", modelId: null, providerId: null, tokens: null, structured: null, messageId: null })), new Promise<typeof hung>((r) => setTimeout(() => r(hung), 330_000))]);
  const reply = replyOrHung === hung ? { error: { name: "HUNG", message: "askOpenCode did not return within 330 s although its own timeout is 240 s" }, text: "", modelId: null, providerId: null, tokens: null, structured: null, messageId: null } : replyOrHung;
  const parsed = parseReply(reply.text);
  const wrote = parsed.calls.find((c) => c.name === "Write");
  stage("L4a", "OpenCode LOCAL-HTTP answers from the LOCAL model (provider llama)", reply.error === null && reply.text.length > 0 && reply.providerId === "llama", `provider=${reply.providerId} model=${reply.modelId} err=${JSON.stringify(reply.error)} tokens=${JSON.stringify(reply.tokens)} wall=${Date.now() - t4} ms reply=${JSON.stringify(reply.text.slice(0, 160))}`);
  stage("L4b", "reply holds a parseable <tool_call> Write", wrote !== undefined, JSON.stringify(wrote ?? parsed).slice(0, 200));
  if (wrote !== undefined) {
    const input = wrote.args as { file_path?: string; content?: string };
    if (typeof input.file_path === "string" && typeof input.content === "string" && !path.isAbsolute(input.file_path) && !input.file_path.includes("..")) fs.writeFileSync(path.join(p4, input.file_path), input.content);
    const v4 = verify(p4);
    stage("L4c", "harness applies the Write, node --test passes", v4.ok, v4.ok ? "" : v4.out.slice(-200));
  }
  exitCode = rows.every((r) => r.ok) ? 0 : 1;
} catch (e) {
  stage("LX", "script error", false, e instanceof Error ? e.message : String(e));
} finally {
  try { openCodeServer.stop(); } catch { /* none */ }
  for (let i = 0; i < 5; i++) { try { fs.rmSync(root, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 1500)); } }
  if (jsonOut !== "") fs.writeFileSync(jsonOut, JSON.stringify(rows, null, 2));
  console.log("\n" + rows.length + " stages, " + rows.filter((r) => r.ok).length + " passed");
  process.exit(exitCode);
}
