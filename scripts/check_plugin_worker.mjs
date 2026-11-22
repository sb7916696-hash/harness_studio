// Integration check: the OpenClaw vci-router plugin's worker protocol against the REAL harness worker.
// Usage (from harness-studio): node scripts/check_plugin_worker.mjs [--backend vci|hf-llm|gliclass] [--model X] [--startup-ms N] [--apps a,b,c]
// Request shapes and reply parsing are ported verbatim from
//   openclaw-main/extensions/vci-router/src/{protocol.ts,worker-client.ts,decisions.ts}
// (protocol.ts uses constructor parameter properties, which node type stripping rejects, so the logic is copied, not imported).
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const backend = opt("backend", "vci");
const model = opt("model", undefined);
const startupMs = Number(opt("startup-ms", 180000));
const APPS = opt("apps", "opencode,codex").split(",");

// ---- ported from protocol.ts ----
const INTENTS = ["conversation","code_explanation","code_generation","bug_fix","refactor","repository_analysis","feature_development","testing","documentation","security_review","devops","database","off_scope","unsafe_request","permission_bypass","unclear"];
const LEVELS = ["easy", "medium", "hard", "none"];
const TIMES = ["short", "medium", "long", "none"];
const UNCLEAR_KINDS = ["ambiguous_request", "conflicting_instructions"];
const ERROR_CLASSES = ["auth","quota_exhausted","rate_limited","busy","billing_required","capability_mismatch","context_limit","other"];
const MAX_APPLICATIONS = 8;
const isOneOf = (v, x) => typeof x === "string" && v.includes(x);
const isRecord = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
function parseRouteReply(reply) {
  if (!isRecord(reply) || reply.kind !== "route" || !isOneOf(INTENTS, reply.intent) || !isOneOf(LEVELS, reply.level) || !isOneOf(TIMES, reply.time)) return undefined;
  const { unclear, named } = reply;
  if (unclear !== undefined && !isOneOf(UNCLEAR_KINDS, unclear)) return undefined;
  if (named !== undefined && named !== "absent" && !(typeof named === "number" && Number.isInteger(named) && named >= 0 && named < MAX_APPLICATIONS)) return undefined;
  return { intent: reply.intent, level: reply.level, time: reply.time, unclear, named };
}
function parseErrorReply(reply) {
  return isRecord(reply) && reply.kind === "error" && isOneOf(ERROR_CLASSES, reply.class) ? reply.class : undefined;
}
function workerErrorCode(line) {
  const code = isRecord(line.error) ? line.error.code : undefined;
  return typeof code === "string" && /^[a-z_]{1,32}$/.test(code) ? code : undefined;
}
// ---- ported from decisions.ts: payloads the plugin sends ----
const routePayload = (text, apps) => ({ task: "route", request: text, ...(apps.length > 0 ? { candidates: apps.map((app) => ({ app })) } : {}) });
const errorPayload = (text) => ({ task: "error", error: { text } });

// ---- ported from worker-client.ts: env allowlist, spawn, line framing ----
const ENV_ALLOW = /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL|VIRTUAL_ENV|HF_.*|TRANSFORMERS_.*|PYTHON.*|TORCH_.*|CUDA_.*|OMP_.*|MKL_.*)$/i;
const env = { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && ENV_ALLOW.test(k)) env[k] = v;

const wargs = ["-m", "vci_brain.inference.worker", "--backend", backend, "--threads", "4", ...(model ? ["--model", model] : [])];
const child = spawn("python", wargs, { cwd: process.cwd(), env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
let stderrTail = "";
child.stderr.on("data", (c) => { stderrTail = (stderrTail + c).slice(-1500); });
const lines = [];
const pending = [];
let buf = "";
let exited = false;
child.on("close", (code) => { exited = true; for (const p of pending.splice(0)) p.reject(new Error(`worker exited (${code})`)); });
child.stdout.on("data", (chunk) => {
  buf += chunk;
  const parts = buf.split("\n");
  buf = parts.pop() ?? "";
  for (const raw of parts) {
    let obj;
    try { obj = JSON.parse(raw.trim()); } catch { obj = undefined; }
    if (!isRecord(obj)) { results.push(["FAIL", "stdout carried a non-JSON-object line", raw.slice(0, 200)]); continue; }
    lines.push(obj);
    const i = pending.findIndex((p) => p.match(obj));
    if (i >= 0) pending.splice(i, 1)[0].resolve(obj);
  }
});
const waitFor = (match, ms) => new Promise((resolve, reject) => {
  const hit = lines.find(match);
  if (hit) return resolve(hit);
  const p = { match, resolve: (o) => { clearTimeout(t); resolve(o); }, reject: (e) => { clearTimeout(t); reject(e); } };
  const t = setTimeout(() => { const j = pending.indexOf(p); if (j >= 0) pending.splice(j, 1); reject(new Error(`timeout ${ms}ms`)); }, ms);
  pending.push(p);
});
let nextId = 1;
async function request(obj, ms = 120000) {
  const id = String(nextId++);
  const line = JSON.stringify({ id, ...obj }) + "\n";
  const w = waitFor((o) => o.id === id, ms);
  child.stdin.write(line);
  return { id, line, ans: await w };
}

const results = [];
const check = (ok, name, detail = "") => results.push([ok ? "PASS" : "FAIL", name, detail]);

try {
  const t0 = Date.now();
  let ready;
  try { ready = await waitFor((o) => o.op === "ready" || o.op === "error", startupMs); }
  catch (e) { check(false, `ready line within ${startupMs}ms`, `${e.message}; stderr tail: ${stderrTail}`); throw e; }
  check(ready.op === "ready", "ready line", `${Date.now() - t0}ms ${JSON.stringify(ready).slice(0, 300)}`);
  if (ready.op !== "ready") throw new Error("no ready");

  let r = await request({ op: "ping" });
  check(r.ans.ok === true && r.ans.op === "pong", "ping", JSON.stringify(r.ans));

  r = await request({ op: "info" });
  check(r.ans.ok === true, "info", JSON.stringify(r.ans).slice(0, 300));

  // Route questions as the plugin sends them: {app}-only candidates.
  const routeQs = [
    "Fix the login bug in auth.ts and run the tests",
    "Explain what the retry logic in worker.py does",
    "Use opencode to refactor the payment module",
    "hmm do the thing with the stuff",
  ];
  for (const q of routeQs) {
    const payload = routePayload(q, APPS);
    const { line, ans } = await request({ op: "decide", ...payload });
    const tag = `route {app}-only :: ${q.slice(0, 40)}`;
    if (ans.ok !== true) { check(false, tag, `plugin would see worker-error(${workerErrorCode(ans)}): ${JSON.stringify(ans.error)}  | line sent: ${line.trim().slice(0, 200)}`); continue; }
    const facts = parseRouteReply(ans.reply);
    const named = typeof facts?.named === "number" ? APPS[facts.named] : "none";
    check(!!facts && named !== undefined, tag, `reply=${JSON.stringify(ans.reply)} -> intent=${facts?.intent} level=${facts?.level} time=${facts?.time} unclear=${facts?.unclear ?? "clear"} application=${named} backend=${ans.backend} model=${ans.model} latency_ms=${ans.latency_ms}`);
  }

  // Route with no candidates at all (plugin omits the field when there is no application question).
  {
    const { ans } = await request({ op: "decide", ...routePayload("Fix the login bug in auth.ts", []) });
    check(ans.ok === true, "route WITHOUT candidates field (plugin omits it when no application question)", ans.ok ? `reply=${JSON.stringify(ans.reply)}` : JSON.stringify(ans.error));
  }

  // Error class.
  for (const text of ["Rate limit exceeded: free-models-per-day", "401 invalid api key", "maximum context length exceeded"]) {
    const { ans } = await request({ op: "decide", ...errorPayload(text) });
    if (ans.ok !== true) { check(false, `error :: ${text}`, `worker-error(${workerErrorCode(ans)}): ${JSON.stringify(ans.error)}`); continue; }
    const cls = parseErrorReply(ans.reply);
    check(!!cls, `error :: ${text}`, `reply=${JSON.stringify(ans.reply)} class=${cls} latency_ms=${ans.latency_ms}`);
  }

  // Bad request: plugin keys off error.code === "bad_request".
  {
    const { ans } = await request({ op: "decide", task: "nope" });
    check(ans.ok === false && workerErrorCode(ans) === "bad_request", "bad request -> ok:false code bad_request", JSON.stringify(ans));
    const w = waitFor((o) => o.ok === false && o.id === null, 5000);
    child.stdin.write("this is not json\n");
    const bad = await w.catch(() => undefined);
    check(!!bad && bad.error?.code === "bad_request", "non-JSON line -> bad_request, process survives", JSON.stringify(bad));
    const p = await request({ op: "ping" });
    check(p.ans.ok === true, "worker alive after bad lines", "");
  }

  // Shutdown.
  {
    const closed = new Promise((res) => child.once("close", (c) => res(c)));
    const { ans } = await request({ op: "shutdown" });
    check(ans.ok === true && ans.op === "shutdown", "shutdown reply", JSON.stringify(ans));
    const code = await Promise.race([closed, new Promise((res) => setTimeout(() => res("still running"), 10000))]);
    check(code === 0, "process exits 0 after shutdown", String(code));
  }
} catch (e) {
  results.push(["FAIL", "script aborted", e.message]);
  if (!exited) child.kill();
}
console.log(`backend=${backend}${model ? " model=" + model : ""}`);
for (const [s, n, d] of results) console.log(`${s}  ${n}${d ? "\n      " + d : ""}`);
const failed = results.filter((r) => r[0] === "FAIL").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
