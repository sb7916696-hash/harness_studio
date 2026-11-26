/**
 * REAL desktop app live check, ONE app per run (the laptop is hot-sensitive and its owner is using it).
 * In-process: no harness server, no model, nothing on 4747/18890/8089/8090. The product's own pieces are used:
 * planForApp (probeDesktop + planDesktop), HybridDesktopDriver (CDP before UIA), DesktopManager.humanLike (last resort, one message).
 *
 *   cd packages/server && npx tsx ../../scripts/live/real-desktop-live.ts <app> [--no-send]
 *   <app>: chatgpt | codex | gemini | opencode | freebuff | free-claude-code
 *
 * Rules kept: never signs in / types credentials / accepts terms / buys; a window that shows a sign-in or paywall is reported
 * needs-login / needs-payment and nothing is typed; exactly one short message; never closes a window that was not started here;
 * the foreground window and the clipboard text are restored and compared; evidence is written to docs/engineering/live/evidence/real-desktop/.
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDesktopManager, DesktopManager, ProfileStore, UiaDriver, CdpDriver, HybridDesktopDriver, launchDebuggable } from "../../packages/server/src/router/desktop/index.js";
import { planForApp } from "../../packages/server/src/router/desktop/connector-bridge.js";
import { freePort } from "../../packages/server/src/router/desktop/cdp-launch.js";
import { inspectSnapshot } from "../../packages/server/src/router/desktop/inspect.js";
import { contentLines, findInput, looksBusy, norm } from "../../packages/server/src/router/desktop/heuristics.js";
import type { DesktopWindow } from "../../packages/server/src/router/desktop/driver.js";

const LOCAL = process.env["LOCALAPPDATA"] ?? "";
/** The Store package's current app folder (its version changes with every update). */
const storeDir = (name: string): string => { try { return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage " + name + ").InstallLocation"], { encoding: "utf8", timeout: 20000 }).trim() + "\\app\\"; } catch { return ""; } };
const WA = storeDir("OpenAI.Codex");
const newest = (dir: string, file: string): string => { try { const v = fs.readdirSync(dir).filter((d) => d.startsWith("app-")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).pop(); return v === undefined ? "" : path.join(dir, v, file); } catch { return ""; } };
// Not listed on purpose: Antigravity (+ IDE) and the Claude app are never driven; Windows Notepad restores the owner's tabs (the control is desktop-control-textbox.ts).
interface Target { key: string; id: string; name: string; exe: string; path: string; aumid?: string; control?: boolean; sharesWith?: string }
const TARGETS: Target[] = [
  { key: "chatgpt", id: "chatgpt", name: "ChatGPT Desktop", exe: "ChatGPT.exe", path: WA + "ChatGPT.exe", aumid: "OpenAI.Codex_2p2nqsd0c76g0!App" },
  { key: "codex", id: "codex-desktop", name: "Codex (desktop)", exe: "Codex.exe", path: WA + "Codex.exe", sharesWith: "chatgpt" },
  { key: "gemini", id: "gemini-app", name: "Gemini (desktop)", exe: "Gemini.exe", path: newest(LOCAL + "\\Google\\Gemini", "Gemini.exe") },
  { key: "opencode", id: "opencode-desktop", name: "OpenCode (desktop)", exe: "OpenCode.exe", path: LOCAL + "\\Programs\\@opencode-aidesktop\\OpenCode.exe" },
  { key: "freebuff", id: "freebuff-desktop", name: "Freebuff (desktop)", exe: "Freebuff.exe", path: LOCAL + "\\Programs\\@codebufffreebuff-desktop\\Freebuff.exe" },
  { key: "free-claude-code", id: "fcc-desktop", name: "Free Claude Code", exe: "fcc-desktop.exe", path: process.env["USERPROFILE"] + "\\.local\\bin\\fcc-desktop.exe" },
];

const PROMPT = "Reply with the single word ok";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ps = (script: string): string => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 20000 }).trim();
const key = process.argv[2] ?? "";
const noSend = process.argv.includes("--no-send");
const t = TARGETS.find((x) => x.key === key);
if (t === undefined) { console.error("app must be one of: " + TARGETS.map((x) => x.key).join(", ")); process.exit(2); }
const evDir = path.resolve(import.meta.dirname ?? ".", "../../docs/engineering/live/evidence/real-desktop");
fs.mkdirSync(evDir, { recursive: true });

/** One real message per installed app, ever: evidence that shows a send blocks another one (also for an exe of the same package). */
const evidenceFile = (k: string) => path.join(evDir, k + ".json");
const alreadySent = (k: string): boolean => { try { const e = JSON.parse(fs.readFileSync(evidenceFile(k), "utf8")) as { messageSent?: boolean; humanLike?: { stages?: string[] } }; return e.messageSent === true || (e.humanLike?.stages ?? []).some((x) => x.startsWith("{\"stage\":\"send") && x.includes("\"ok\":true")); } catch { return false; } };
const sentBefore = alreadySent(t.key) || (t.sharesWith !== undefined && alreadySent(t.sharesWith));
if (sentBefore && !noSend) { console.error(t.name + ": a message was already sent to this installed app; run with --no-send"); process.exit(2); }

const rec: Record<string, unknown> = { app: t.name, key: t.key, startedAt: new Date().toISOString(), exe: t.exe };
const note = (k: string, v: unknown) => { rec[k] = v; };

function clipText(): string | null { try { return ps("Get-Clipboard -Raw"); } catch { return null; } }
function windowPng(hwnd: number, file: string): boolean {
  try {
    ps(`Add-Type -AssemblyName System.Drawing; Add-Type -ReferencedAssemblies System.Drawing @'
using System; using System.Runtime.InteropServices; using System.Drawing; using System.Drawing.Imaging;
public static class WS { [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r); [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
 public struct RECT { public int L,T,R,B; }
 public static void Save(long hw, string f){ RECT r; GetWindowRect((IntPtr)hw, out r); int w=r.R-r.L,h=r.B-r.T; if(w<=0||h<=0) return; using(var b=new Bitmap(w,h)){ using(var g=Graphics.FromImage(b)){ IntPtr dc=g.GetHdc(); PrintWindow((IntPtr)hw,dc,2); g.ReleaseHdc(dc);} b.Save(f, ImageFormat.Png);} } }
'@; [WS]::Save(${hwnd}, '${file.replace(/'/g, "''")}')`);
    return fs.existsSync(file);
  } catch { return false; }
}

async function main() {
  const uia = new UiaDriver();
  const cdp = new CdpDriver();
  const hybrid = new HybridDesktopDriver(uia, cdp);
  const fg0 = await uia.foregroundInfo().catch(() => null);
  const clip0 = clipText();
  note("foregroundBefore", fg0);
  const preWins = await uia.listWindows({ exe: t!.exe }).catch(() => [] as DesktopWindow[]);
  const prePids = new Set(preWins.map((w) => w.pid));
  note("alreadyRunning", preWins.length > 0);
  const spawned: number[] = [];

  // ---- plan (read-only probe + plan) ----
  let exePath = t!.path;
  if (exePath === "" && preWins[0] !== undefined) exePath = preWins[0].exePath;
  const status: { value: string; reason: string } = { value: "unconnectable", reason: "" };
  try {
    if (exePath !== "") {
      const planned = await planForApp({ exePath, ...(preWins[0] !== undefined ? { pid: preWins[0].pid, title: preWins[0].title } : {}) }, { driver: uia, relaunchPort: await freePort(), timeoutMs: 3000 });
      note("frameworks", planned.evidence.frameworks.map((f) => f.framework + ":" + f.score));
      note("plan", planned.plan.ways.map((w) => ({ mechanism: w.mechanism, ready: w.ready, label: w.label })));
      note("planUnconnectable", planned.plan.unconnectable);
      hybrid.useOrderFromPlan(t!.exe, planned.plan);
      note("hybridOrder", hybrid.orderFor({ exe: t!.exe }));
    }
  } catch (e) { note("planError", (e as Error).message); }

  // ---- window (start the app only when it is not running) ----
  let wins = await hybrid.listWindows({ exe: t!.exe }).catch(() => [] as DesktopWindow[]);
  let relaunched = false;
  if (!wins.some((w) => w.visible)) {
    note("startAttempt", "not running; starting it");
    if (t!.control === true) {
      spawn("notepad.exe", [], { detached: true, stdio: "ignore" }).unref();
    } else if (t!.path !== "" && fs.existsSync(t!.path)) {
      const r = await launchDebuggable({ exePath: t!.path, waitMs: 20000, onChild: (p) => spawned.push(p) });
      relaunched = r.ok;
      note("launch", r);
      if (!r.ok) {
        // The program refuses or ignores the debug flag: the only thing left is a plain start of the same file (UIA / human-like ways), tracked by pid.
        const c = spawn(t!.path, process.argv.includes("--a11y") ? ["--force-renderer-accessibility"] : [], { detached: true, stdio: "ignore" });
        c.unref();
        if (c.pid !== undefined) spawned.push(c.pid);
        note("launchFallback", "plain start without the debug flag, pid " + c.pid);
        await sleep(6000);
      }
      // (A plain start through shell:AppsFolder is not done: it would leave an instance this script cannot track.)
    }
    for (let i = 0; i < 40 && !wins.some((w) => w.visible); i++) { await sleep(1000); wins = await hybrid.listWindows({ exe: t!.exe }).catch(() => [] as DesktopWindow[]); }
  }
  note("relaunchNeeded", relaunched);
  const win = wins.find((w) => w.visible) ?? null;
  if (win === null) {
    status.value = "unconnectable"; status.reason = "no visible window appeared"; return finish();
  }
  note("window", { title: win.title, pid: win.pid, hwnd: win.hwnd, way: hybrid.wayOf(win) });
  if (!prePids.has(win.pid)) spawned.push(win.pid);

  // ---- read-only inspection: sign-in / paywall? ----
  let snap = null as Awaited<ReturnType<typeof hybrid.snapshot>> | null;
  for (let i = 0; i < 25; i++) {
    snap = await hybrid.snapshot(win, { maxNodes: 600, maxDepth: 14 }).catch((e: Error) => { note("snapshotError", e.message); return null; });
    if (snap !== null && snap.nodes.length > 2) break;
    await sleep(1000);
  }
  let blocked: string | null = null;
  if (snap !== null) {
    const insp = inspectSnapshot(t!.id, win, snap, Date.now());
    note("inspection", { connectability: insp.connectability, authState: insp.authState, controls: insp.controls, controlCount: insp.controlCount, reason: insp.reason });
    const texts = snap.nodes.map((n) => n.name).filter((s) => s !== "");
    note("visibleTextCount", texts.length); note("visibleTextSample", t!.control === true || t!.key === "claude" ? "[withheld: may hold the owner's own content]" : texts.slice(0, 40));
    const joined = texts.join(" | ");
    const hasPassword = snap.nodes.some((n) => /password/i.test(n.name));
    if (insp.authState === "sign-in-required" || hasPassword || /(log ?in|sign ?in|sign ?up|continue with (google|apple|microsoft|email)|create (an )?account|welcome back|enter your email)/i.test(joined) && !insp.controls.messageBox) { blocked = "needs-login"; }
    else if (/(upgrade (to|your)|subscribe|choose a plan|start (your )?(free )?trial|payment (required|method)|billing)/i.test(joined) && !insp.controls.messageBox) { blocked = "needs-payment"; }
  }
  if (snap !== null && findInput(snap.nodes) === null && hybrid.wayOf(win) === "uia" && t!.control !== true && t!.key !== "claude") {
    // Nothing readable in the tree: what a person sees (OCR of the window itself) tells a sign-in screen from a blind app.
    try {
      await hybrid.wakeAccessibility?.(win).catch(() => undefined);
      let o = await hybrid.ocrWindow!(win);
      for (let i = 0; i < 8 && /loading/i.test(JSON.stringify(o.lines)); i++) { await sleep(4000); o = await hybrid.ocrWindow!(win); }
      snap = await hybrid.snapshot(win, { maxNodes: 600, maxDepth: 14 }).catch(() => snap);
      note("ocrLines", o.lines.map((l: unknown) => (typeof l === "string" ? l : (l as { text?: string }).text ?? "")).slice(0, 25));
      const oj = JSON.stringify(rec["ocrLines"]);
      if (/(log ?in|sign ?in|sign ?up|continue with|create (an )?account|welcome back|get started)/i.test(oj)) blocked = "needs-login";
    } catch (e) { note("ocrError", (e as Error).message.slice(0, 160)); }
  }
  // Screenshots can hold account names or the owner's content: they go to the temp folder, never into the repository.
  const shot = path.join(os.tmpdir(), "vel-desktop-" + t!.key + "-before.png");
  note("shot", windowPng(win.hwnd, shot) ? shot : null);
  if (blocked !== null) { status.value = blocked; status.reason = "the window shows a " + (blocked === "needs-login" ? "sign-in" : "payment") + " screen instead of a message box; nothing was typed"; return finish(); }
  // A draft left by an earlier run of THIS script (our own prompt) is cleared; any other text is the user's and is never touched.
  if (snap !== null) {
    const box = findInput(snap.nodes);
    if (box !== null) {
      const v = await hybrid.readValue(snap.seq, box.node.id).catch(() => null);
      note("messageBoxHolds", v === null ? null : v === "" ? "" : norm(v) === norm(PROMPT) ? "[our own earlier prompt]" : "[other text, " + v.length + " chars: left alone]");
      if (v !== null && norm(v) === norm(PROMPT)) note("ownDraftCleared", await hybrid.clear(snap.seq, box.node.id).catch(() => false));
    }
  }
  if (noSend) { status.value = "not-sent"; status.reason = "--no-send"; return finish(); }

  // ---- one real message through the product's human-like path ----
  const grants = { allowed: () => true, set: () => {}, consent: () => true, setConsent: () => {} };
  const mgr: DesktopManager = t!.control === true || t!.key === "free-claude-code"
    ? new DesktopManager({ driver: hybrid, profiles: new ProfileStore(null), grants, apps: () => [{ id: t!.id, name: t!.name, exe: t!.exe, installed: true, running: true, desktop: {}, path: exePath || null }], timing: { replyTimeoutMs: 90_000 } })
    : createDesktopManager({ dataDir: null, grants, driver: hybrid, timing: { replyTimeoutMs: 90_000 }, scan: () => [{ id: t!.id, name: t!.name, kind: "desktop", path: t!.path, running: true, sources: [], evidence: [], transport: null, status: "candidate", reasonCode: "OK", humanReason: "", fixHint: "", ways: [] }] as never });
  const trace: string[] = [];
  if (t!.control !== true && t!.key !== "claude") {
    const orig = hybrid.snapshot.bind(hybrid);
    const t0 = Date.now();
    hybrid.snapshot = async (w, l) => { const sn = await orig(w, l); trace.push(((Date.now() - t0) / 1000).toFixed(1) + "s " + JSON.stringify(contentLines(sn.nodes).slice(-6).map((x) => x.slice(0, 60))) + (looksBusy(sn.nodes) ? " BUSY" : "")); return sn; };
  }
  const r = await mgr.humanLike(t!.id, PROMPT);
  note("trace", trace.slice(0, 40));
  note("humanLike", { ok: r.ok, mode: r.mode, failure: r.failure, detail: r.detail, readVia: r.readVia, foregroundRestored: r.foregroundRestored, clipboardRestored: r.clipboardRestored, verifiedNew: r.verifiedNew, ms: r.ms, stages: r.stages.map((s) => JSON.stringify(s).slice(0, 80)) });
  note("answer", r.reply.slice(0, 400));
  note("messageSent", r.stages.some((s) => s.stage.startsWith("send") && s.ok));
  windowPng(win.hwnd, path.join(os.tmpdir(), "vel-desktop-" + t!.key + "-after.png"));
  if (r.ok) { status.value = "connected"; status.reason = "answered through " + (r.readVia ?? "?") + ", mode " + r.mode; }
  else {
    status.value = r.failure === "refused" ? "refused-by-guard" : r.failure === "no-input-found" ? "unconnectable" : r.failure ?? "error";
    status.reason = r.detail;
  }
  return finish();

  async function finish() {
    note("status", status.value); note("statusReason", status.reason);
    // cleanup: only processes started here (never Notepad: its restored tabs are the user's business)
    const closed: number[] = [];
    if (t!.control !== true) for (const p of new Set(spawned)) { if (prePids.has(p)) continue; try { execFileSync("taskkill.exe", ["/PID", String(p), "/T", "/F"], { stdio: "ignore" }); } catch { /* partly gone */ } closed.push(p); }
    note("closedPidsStartedHere", closed);
    await sleep(600);
    // restore foreground (best effort) and compare
    const fg1 = await uia.foregroundInfo().catch(() => null);
    if (fg0 !== null && fg1 !== null && fg0.hwnd !== fg1.hwnd) {
      const back = (await uia.listWindows({ pids: [fg0.pid] }).catch(() => [] as DesktopWindow[])).find((w) => w.hwnd === fg0.hwnd);
      if (back !== undefined) await uia.foreground(back).catch(() => undefined);
    }
    const fg2 = await uia.foregroundInfo().catch(() => null);
    note("foregroundAfter", fg2);
    note("foregroundSame", fg0 !== null && fg2 !== null && fg0.hwnd === fg2.hwnd);
    note("clipboardSame", clip0 === clipText());
    rec["finishedAt"] = new Date().toISOString();
    // A probe-only run never overwrites the record of the real message.
    fs.writeFileSync(sentBefore ? path.join(evDir, t!.key + "-probe.json") : evidenceFile(t!.key), JSON.stringify(rec, null, 2));
    console.log(JSON.stringify(rec, null, 2));
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
