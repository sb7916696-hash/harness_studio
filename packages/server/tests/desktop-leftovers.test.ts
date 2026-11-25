/**
 * Desktop leftovers. Class: unit/mock (fake drivers, pure functions) plus local-fixture (temp install folders read through the real read-only
 * fs deps). No window, process, port or setting is touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HybridDesktopDriver } from "../src/router/desktop/hybrid-driver.js";
import { CDP_HWND_BASE, type CdpDriver } from "../src/router/desktop/cdp-driver.js";
import type { DesktopDriver, DesktopWindow } from "../src/router/desktop/driver.js";
import { lookupFramework, SEED_SCORE } from "../src/router/desktop/knowledge.js";
import { classifyUnconnectable } from "../src/router/desktop/unconnectable.js";
import { checkAccessibilityWake, SPARSE_NODES } from "../src/router/desktop/a11y-wake.js";
import { planForApp } from "../src/router/desktop/connector-bridge.js";
import { explainUnconnectable, type DiscoveredApp } from "../src/desktop-scan.js";
import { planDesktop } from "../src/connectors/index.js";
import type { FrameworkEvidence } from "../src/connectors/probes/desktop.js";

const fw = (framework: string, score: number, evidence: string[]): FrameworkEvidence => ({ framework, score, evidence, note: "" });
const win = (hwnd: number, className = "X"): DesktopWindow => ({ hwnd, pid: 10, title: "w", className, rect: [0, 0, 800, 600], visible: true, exePath: "C:\\a\\app.exe", version: "1" });

function tempApp(files: string[], exeName = "App.exe"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-leftovers-"));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), "x");
  }
  const exe = path.join(dir, exeName);
  fs.writeFileSync(exe, "stub");
  return exe;
}

describe("one framework lookup: registry seed over cookbook signatures", () => {
  it("no seed: the cookbook result is returned unchanged", () => {
    const d = [fw("qt", 2, ["file Qt6Core.dll"])];
    expect(lookupFramework(d)).toEqual({ frameworks: d, decidedBy: "cookbook" });
    expect(lookupFramework([], { source: "x" })).toEqual({ frameworks: [], decidedBy: "none" });
  });

  it("a seed wins and is first, even against a different folder signature, which stays visible", () => {
    const r = lookupFramework([fw("qt", 2, ["file Qt6Core.dll"])], { framework: "Electron", source: "demo" });
    expect(r.decidedBy).toBe("registry-seed");
    expect(r.frameworks.map((f) => f.framework)).toEqual(["electron", "qt"]);
    expect(r.frameworks[0]!.score).toBe(SEED_SCORE);
    expect(r.frameworks[0]!.evidence[0]).toBe("registry seed (demo)");
  });

  it("a seed that agrees with the folder adds to its evidence", () => {
    const r = lookupFramework([fw("electron", 3, ["file resources/app.asar"])], { framework: "electron" });
    expect(r.frameworks).toHaveLength(1);
    expect(r.frameworks[0]).toMatchObject({ score: 3 + SEED_SCORE, evidence: ["registry seed", "file resources/app.asar"] });
  });

  it("planForApp uses it: an empty folder plus an electron seed plans a DevTools relaunch; the same folder without a seed does not", async () => {
    const exe = tempApp([]);
    const without = await planForApp({ exePath: exe }, { timeoutMs: 500 });
    expect(without.plan.ways.some((w) => w.mechanism === "electron-cdp")).toBe(false);
    const withSeed = await planForApp({ exePath: exe }, { timeoutMs: 500, seed: { framework: "electron", source: "t" } });
    expect(withSeed.decidedBy).toBe("registry-seed");
    expect(withSeed.plan.ways[0]!.mechanism).toBe("electron-cdp");
  });
});

describe("distinct reasons for programs that cannot be driven", () => {
  const base = { frameworks: [] as FrameworkEvidence[] };
  it("remote desktop / VM viewer by program name or window class", () => {
    expect(classifyUnconnectable({ ...base, exePath: "C:\\Windows\\System32\\mstsc.exe" }).code).toBe("remote-desktop");
    expect(classifyUnconnectable({ ...base, exePath: "C:\\x\\viewer.exe", windowClass: "TscShellContainerClass" }).code).toBe("remote-desktop");
  });
  it("DRM / anti-cheat parts, said as seen in file names only", () => {
    const r = classifyUnconnectable({ ...base, exePath: "C:\\g\\game.exe", files: ["EasyAntiCheat", "game.exe"] });
    expect(r.code).toBe("drm");
    expect(r.reason).toMatch(/file names only/);
  });
  it("game engine", () => {
    const r = classifyUnconnectable({ exePath: "C:\\g\\game.exe", frameworks: [fw("game-engine", 1, ["file UnityPlayer.dll"])] });
    expect(r.code).toBe("game-engine");
    expect(r.reason).toMatch(/UnityPlayer\.dll/);
  });
  it("Java without the Access Bridge: absent vs not checked are worded differently; present means no finding", () => {
    const java = [fw("java", 1, ["file jvm.dll"])];
    expect(classifyUnconnectable({ exePath: "C:\\j\\app.exe", frameworks: java, javaAccessBridge: false }).reason).toMatch(/not installed or not enabled/);
    expect(classifyUnconnectable({ exePath: "C:\\j\\app.exe", frameworks: java }).reason).toMatch(/not checked/);
    expect(classifyUnconnectable({ exePath: "C:\\j\\app.exe", frameworks: java, javaAccessBridge: true }).code).toBe("none");
  });
  it("Flutter without proven semantics", () => {
    const r = classifyUnconnectable({ exePath: "C:\\f\\app.exe", frameworks: [fw("flutter", 1, ["file flutter_windows.dll"])] });
    expect(r.code).toBe("flutter-no-semantics");
    expect(r.reason).toMatch(/semantics/);
  });
  it("an Electron app that also ships a JVM or Flutter file is not mislabelled", () => {
    expect(classifyUnconnectable({ exePath: "C:\\e\\app.exe", frameworks: [fw("electron", 5, []), fw("java", 1, [])] }).code).toBe("none");
  });
  it("the reasons are all different sentences", () => {
    const reasons = [
      classifyUnconnectable({ ...base, exePath: "mstsc.exe" }),
      classifyUnconnectable({ ...base, exePath: "g.exe", files: ["beservice.exe"] }),
      classifyUnconnectable({ exePath: "g.exe", frameworks: [fw("game-engine", 1, ["file SDL2.dll"])] }),
      classifyUnconnectable({ exePath: "j.exe", frameworks: [fw("java", 1, [])] }),
      classifyUnconnectable({ exePath: "f.exe", frameworks: [fw("flutter", 1, [])] }),
    ].map((r) => r.reason);
    expect(new Set(reasons).size).toBe(5);
  });

  function appAt(exe: string): DiscoveredApp {
    return { path: exe, connectability: "UNCONNECTABLE", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE", connectabilityNote: "generic" } as unknown as DiscoveredApp;
  }
  it("explainUnconnectable (local fixture folders) writes the specific reason into the note", async () => {
    const game = appAt(tempApp(["UnityPlayer.dll"], "Game.exe"));
    await explainUnconnectable(game);
    expect(game.connectabilityNote).toMatch(/^Not driven: .*game engine/);
    const drm = appAt(tempApp(["EasyAntiCheat/x.dll", "BEService.exe"], "Shooter.exe"));
    await explainUnconnectable(drm);
    expect(drm.connectabilityNote).toMatch(/copy-protection or anti-cheat/);
    const flutter = appAt(tempApp(["flutter_windows.dll"], "FApp.exe"));
    await explainUnconnectable(flutter);
    expect(flutter.connectabilityNote).toMatch(/Flutter/);
    const java = appAt(tempApp(["jvm.dll"], "JApp.exe"));
    await explainUnconnectable(java, { SystemRoot: path.join(os.tmpdir(), "no-such-windows-root") });
    expect(java.connectabilityNote).toMatch(/Java Access Bridge.*not installed or not enabled/);
  });

  it("the planner's own game-only sentence still exists for a game with a UIA-less plan", () => {
    const plan = planDesktop({ frameworks: [fw("game-engine", 1, ["file SDL2.dll"])], cdpPortFromCmdline: null, cdp: null, uia: null, uiaOpaque: false, notes: [] });
    expect(plan.unconnectable).toMatch(/game\/engine/);
  });
});

describe("plan at first use for a program that is already running (mock drivers)", () => {
  function fake(hwnd: number, has: boolean) {
    const calls: string[] = [];
    return {
      calls,
      supported: () => ({ ok: true as const }),
      listWindows: async () => { calls.push("list"); return has ? [win(hwnd)] : []; },
      attachable: async () => has,
      ancestors: async () => [],
      foregroundInfo: async () => ({ hwnd: 1, pid: 1, exe: "x" }),
      abort() {},
      close() {},
    };
  }
  const uiaOnlyPlan = { ways: [{ mechanism: "uia" }, { mechanism: "human-like" }] };

  it("computes the plan once, caches it, and a UIA-only plan never probes DevTools first", async () => {
    const cdp = fake(CDP_HWND_BASE + 1, true);
    const uia = fake(42, true);
    const h = new HybridDesktopDriver(uia as unknown as DesktopDriver, cdp as unknown as CdpDriver);
    let asked = 0;
    h.usePlanner(async () => { asked++; return uiaOnlyPlan; });
    const a = await h.listWindows({ exe: "App.exe" });
    const b = await h.listWindows({ exe: "C:\\x\\app.exe" });
    expect(asked).toBe(1);
    expect(h.wayOf(a[0]!)).toBe("uia");
    expect(h.wayOf(b[0]!)).toBe("uia");
    expect(cdp.calls).toEqual([]);
    expect(h.lastChoice("app.exe")).toMatchObject({ way: "uia", order: ["uia", "electron-cdp"] });
  });

  it("a failing or empty planner keeps the default order and is not retried", async () => {
    const cdp = fake(CDP_HWND_BASE + 1, true);
    const uia = fake(42, true);
    const h = new HybridDesktopDriver(uia as unknown as DesktopDriver, cdp as unknown as CdpDriver);
    let asked = 0;
    h.usePlanner(async () => { asked++; throw new Error("no folder"); });
    const ws = await h.listWindows({ exe: "app.exe" });
    await h.listWindows({ exe: "app.exe" });
    expect(asked).toBe(1);
    expect(h.wayOf(ws[0]!)).toBe("electron-cdp");
  });

  it("an order set earlier (by the launcher) is not replaced by the planner", async () => {
    const h = new HybridDesktopDriver(fake(42, true) as unknown as DesktopDriver, fake(CDP_HWND_BASE + 1, true) as unknown as CdpDriver);
    let asked = 0;
    h.usePlanner(async () => { asked++; return uiaOnlyPlan; });
    h.useOrder("app.exe", ["electron-cdp"]);
    await h.listWindows({ exe: "app.exe" });
    expect(asked).toBe(0);
  });
});

describe("accessibility wake-up check (mock driver)", () => {
  const nodes = (n: number) => ({ nodes: Array.from({ length: n }, (_, i) => ({ id: "n" + i })) });
  function driver(counts: number[]) {
    let i = 0;
    let woken = 0;
    const d = {
      snapshot: async () => nodes(counts[Math.min(i++, counts.length - 1)]!),
      wakeAccessibility: async () => { woken++; return { asked: 1 }; },
    };
    return { d: d as unknown as DesktopDriver, woken: () => woken };
  }
  const noSleep = { sleep: async () => undefined };

  it("not applicable for a DevTools window and for a non-Chromium class", async () => {
    const { d, woken } = driver([3]);
    expect((await checkAccessibilityWake(d, win(CDP_HWND_BASE + 1, "Chrome_WidgetWin_1"))).applicable).toBe(false);
    expect((await checkAccessibilityWake(d, win(5, "WindowsForms10.Window"))).applicable).toBe(false);
    expect(woken()).toBe(0);
  });
  it("an already built tree is not asked", async () => {
    const { d, woken } = driver([SPARSE_NODES + 5]);
    const r = await checkAccessibilityWake(d, win(5, "Chrome_WidgetWin_1"), noSleep);
    expect(r).toMatchObject({ applicable: true, woke: false, asked: 0 });
    expect(woken()).toBe(0);
  });
  it("a sparse tree is asked once and reported as woken when it grows", async () => {
    const { d, woken } = driver([3, 3, 40]);
    const r = await checkAccessibilityWake(d, win(5, "Chrome_WidgetWin_1"), noSleep);
    expect(r).toMatchObject({ applicable: true, woke: true, before: 3, after: 40, asked: 1 });
    expect(woken()).toBe(1);
  });
  it("a tree that stays empty is reported honestly, with nothing relaunched", async () => {
    const { d } = driver([3]);
    const r = await checkAccessibilityWake(d, win(5, "Chrome_WidgetWin_1"), noSleep);
    expect(r.woke).toBe(false);
    expect(r.note).toMatch(/nothing was relaunched or changed/);
  });
});
