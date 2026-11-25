/**
 * Local live check of the UI-Automation way (and the hybrid's fallback) against harmless Windows programs: Notepad and Calculator.
 * No AI app is touched. It starts the program itself, types a marker into Notepad's text area, reads it back, and presses digits in
 * Calculator by reading its snapshot. It closes only the processes it started (by window pid).
 *   cd packages/server && npx tsx ../../scripts/live/desktop-uia-local.ts
 */
import { spawn, execFileSync } from "node:child_process";
import { HybridDesktopDriver } from "../../packages/server/src/router/desktop/hybrid-driver.js";
import { CdpDriver } from "../../packages/server/src/router/desktop/cdp-driver.js";
import { UiaDriver } from "../../packages/server/src/router/desktop/uia-driver.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hybrid = new HybridDesktopDriver(new UiaDriver(), new CdpDriver());
const uia0 = new UiaDriver();
const results: string[] = [];
const killPids = new Set<number>();
/** Processes that existed before this script started: never closed by it (Notepad may reopen the user's own restored document in the same process). */
const preexisting = new Set<number>();

async function findWindow(exes: string[], match: RegExp, before: Set<number>, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const all = (await Promise.all(exes.map((e) => uia0.listWindows({ exe: e })))).flat();
    const w = all.find((x) => x.visible && match.test(x.title) && !before.has(x.hwnd));
    if (w) return w;
    await sleep(500);
  }
  return null;
}

async function main() {
  const uia = new UiaDriver();
  for (const e of ["notepad.exe", "CalculatorApp.exe", "calc.exe", "ApplicationFrameHost.exe"]) for (const w of await uia.listWindows({ exe: e })) preexisting.add(w.pid);
  const exesN = ["notepad.exe"];
  const before = new Set((await uia.listWindows({ exe: "notepad.exe" })).map((w) => w.hwnd));
  // Notepad
  spawn("notepad.exe", [], { detached: true, stdio: "ignore" }).unref();
  const np = await findWindow(exesN, /.*/, before);
  if (np === null) results.push("Notepad: BLOCKED (no window found)");
  else {
    if (!preexisting.has(np.pid)) killPids.add(np.pid);
    const w = (await hybrid.listWindows({ pids: [np.pid] })).find((x) => x.hwnd === np.hwnd) ?? np;
    results.push("Notepad way: " + hybrid.wayOf(w) + " (expected uia)");
    await hybrid.foreground(w);
    const snap = await hybrid.snapshot(w);
    const edit = snap.nodes.find((n) => n.type === "Edit" || n.type === "Document");
    if (edit === undefined) results.push("Notepad: FAIL (no text area in snapshot; types: " + [...new Set(snap.nodes.map((n) => n.type))].join(",") + ")");
    else {
      const ins = await hybrid.insert(w, snap.seq, edit.id, "VEL-UIA-CHECK-123", "paste").catch((e: Error) => e.message);
      await sleep(500);
      const s2 = await hybrid.snapshot(w);
      const e2 = s2.nodes.find((n) => n.type === "Edit" || n.type === "Document");
      const val = e2 === undefined ? null : await hybrid.readValue(s2.seq, e2.id).catch(() => null);
      const text = JSON.stringify(s2.nodes);
      results.push("Notepad insert " + JSON.stringify(ins) + "; read-back " + (val?.includes("VEL-UIA-CHECK-123") || text.includes("VEL-UIA-CHECK-123") ? "PASS" : "FAIL (" + JSON.stringify(val) + ")"));
    }
  }
  // Calculator
  const exesC = ["CalculatorApp.exe", "calc.exe", "ApplicationFrameHost.exe"];
  const before2 = new Set((await Promise.all(exesC.map((e) => uia.listWindows({ exe: e })))).flat().map((w) => w.hwnd));
  spawn("calc.exe", [], { detached: true, stdio: "ignore" }).unref();
  const calc = await findWindow(exesC, /calculator/i, before2);
  if (calc === null) results.push("Calculator: BLOCKED (no window found)");
  else {
    if (!preexisting.has(calc.pid)) killPids.add(calc.pid);
    await hybrid.foreground(calc);
    const snap = await hybrid.snapshot(calc);
    const btn = (name: string) => snap.nodes.find((n) => n.type === "Button" && n.name.toLowerCase() === name);
    const seq = ["seven", "plus", "eight", "equals"];
    let ok = true;
    for (const nm of seq) {
      const b = btn(nm);
      if (b === undefined) { ok = false; results.push("Calculator: button " + nm + " not found"); break; }
      await hybrid.invoke(calc, snap.seq, b.id).catch((e: Error) => { ok = false; results.push("invoke " + nm + ": " + e.message); });
    }
    await sleep(700);
    const s2 = await hybrid.snapshot(calc);
    const shown = JSON.stringify(s2.nodes);
    results.push("Calculator 7+8: " + (ok && /Display is 15/i.test(shown) ? "PASS (Display is 15)" : "FAIL/PARTIAL: " + (/Display is[^"]*/i.exec(shown)?.[0] ?? "no display text")));
  }
}

main().catch((e) => results.push("ERROR " + (e as Error).message)).finally(() => {
  for (const pid of killPids) { try { execFileSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" }); } catch { /* gone or Store host */ } }
  hybrid.close();
  console.log(results.join("\n"));
  process.exit(0);
});
