/**
 * Notepad-class control for the real desktop run: a WPF window with one multiline text box, opened and closed by this script
 * (Windows 11 Notepad is not used: it restores the owner's own tabs). No AI app, no message. Real UIA driver, no focus asked for.
 *
 *   cd packages/server && npx tsx ../../scripts/live/desktop-control-textbox.ts
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CdpDriver, HybridDesktopDriver, UiaDriver } from "../../packages/server/src/router/desktop/index.js";
import { humanLikeAsk } from "../../packages/server/src/router/desktop/human-like.js";
import { findInput } from "../../packages/server/src/router/desktop/heuristics.js";

const TITLE = "VEL control textbox " + process.pid;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const form = `Add-Type -AssemblyName PresentationFramework, WindowsBase
$w = New-Object System.Windows.Window; $w.Title = '${TITLE}'; $w.Width = 500; $w.Height = 300; $w.ShowActivated = $false
$t = New-Object System.Windows.Controls.TextBox; $t.AcceptsReturn = $true; $t.TextWrapping = 'Wrap'
[System.Windows.Automation.AutomationProperties]::SetName($t, 'Message'); $w.Content = $t
$x = New-Object System.Windows.Threading.DispatcherTimer; $x.Interval = [TimeSpan]::FromSeconds(90); $x.Add_Tick({ $w.Close() }); $x.Start()
[void]$w.ShowDialog()`;

async function main() {
  const hybrid = new HybridDesktopDriver(new UiaDriver(), new CdpDriver());
  const fg0 = await hybrid.foregroundInfo();
  const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-EncodedCommand", Buffer.from(form, "utf16le").toString("base64")], { stdio: "ignore", windowsHide: false });
  const rec: Record<string, unknown> = { app: "WPF text box (control)", startedAt: new Date().toISOString(), class: "local-fixture", foregroundBefore: fg0.exe };
  try {
    let win;
    for (let i = 0; i < 40 && win === undefined; i++) { await sleep(500); win = (await hybrid.listWindows({ pids: [child.pid!] })).find((w) => w.visible && w.title === TITLE); }
    if (win === undefined) throw new Error("the control window did not appear");
    rec["way"] = hybrid.wayOf(win);
    rec["foregroundAfterOpen"] = (await hybrid.foregroundInfo()).exe;
    const fgOpen = await hybrid.foregroundInfo();
    let snap = await hybrid.snapshot(win);
    for (let i = 0; i < 20 && findInput(snap.nodes) === null; i++) { await sleep(500); snap = await hybrid.snapshot(win); }
    const box = findInput(snap.nodes);
    if (box === null) throw new Error("no text box in the snapshot");
    const ins = await hybrid.insert(win, snap.seq, box.node.id, "VEL control text", "value");
    snap = await hybrid.snapshot(win);
    const again = findInput(snap.nodes)!;
    rec["insert"] = ins;
    rec["readBack"] = await hybrid.readValue(snap.seq, again.node.id);
    const fgIns = await hybrid.foregroundInfo();
    rec["foregroundAfterInsert"] = fgIns.exe;
    rec["foregroundUnchangedByInsert"] = fgIns.hwnd === fgOpen.hwnd;
    // The box now holds text: the human-like run must refuse it, and must not bring the window forward to try again.
    const r = await humanLikeAsk(hybrid, win, "Reply with the single word ok");
    rec["notEmpty"] = { ok: r.ok, failure: r.failure, mode: r.mode, detail: r.detail, stages: r.stages.map((s) => s.stage) };
    const kept = await hybrid.snapshot(win).then((s) => hybrid.readValue(s.seq, findInput(s.nodes)!.node.id));
    rec["textKept"] = kept === "VEL control text";
    if (kept !== "VEL control text") rec["textNow"] = kept?.slice(0, 60);
    // The product path (humanLikeAsk) from an empty box: a WPF value set takes the foreground; it must be given back and reported.
    await hybrid.snapshot(win).then((s) => hybrid.clear(s.seq, findInput(s.nodes)!.node.id));
    const front = (await hybrid.listWindows({ exe: fg0.exe + ".exe" })).find((w) => w.hwnd === fg0.hwnd);
    if (front !== undefined) await hybrid.foreground(front);
    const fgBeforeAsk = await hybrid.foregroundInfo();
    const q = await humanLikeAsk(hybrid, win, "VEL control text", { timing: { pollMs: 300, quietMs: 600, replyTimeoutMs: 3000 } });
    rec["emptyBoxRun"] = { ok: q.ok, failure: q.failure, mode: q.mode, foregroundRestored: q.foregroundRestored, detail: q.detail, stages: q.stages.map((s) => s.stage), foregroundSame: (await hybrid.foregroundInfo()).hwnd === fgBeforeAsk.hwnd };
    const fgEnd = await hybrid.foregroundInfo();
    rec["foregroundAfterRefusal"] = fgEnd.exe;
    rec["foregroundUnchangedByRefusal"] = fgEnd.hwnd === fgIns.hwnd;
  } catch (e) {
    rec["error"] = (e as Error).message;
  } finally {
    child.kill(); // only the window this script opened
    hybrid.close();
    rec["finishedAt"] = new Date().toISOString();
    fs.writeFileSync(path.resolve(import.meta.dirname ?? ".", "../../docs/engineering/live/evidence/real-desktop/control-textbox.json"), JSON.stringify(rec, null, 2));
    console.log(JSON.stringify(rec, null, 2));
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
