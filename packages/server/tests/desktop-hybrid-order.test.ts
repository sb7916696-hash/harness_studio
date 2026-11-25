/**
 * The hybrid driver asks CDP and UIA in the order the connector plan (planDesktop) gives for each app. Class: mock (fake CDP and UIA drivers),
 * with the plans coming from the real planner on fixture evidence. No window, no process, no port is touched.
 */
import { describe, expect, it } from "vitest";
import { HybridDesktopDriver } from "../src/router/desktop/hybrid-driver.js";
import { CDP_HWND_BASE, type CdpDriver } from "../src/router/desktop/cdp-driver.js";
import type { DesktopDriver, DesktopWindow } from "../src/router/desktop/driver.js";
import { planDesktop, type DesktopEvidence } from "../src/connectors/index.js";

const win = (hwnd: number, title: string): DesktopWindow => ({ hwnd, pid: 10, title, className: "X", rect: [0, 0, 800, 600], visible: true, exePath: "C:\\a\\app.exe", version: "1" });

function fake(hwnd: number, has: boolean) {
  const calls: string[] = [];
  return {
    calls,
    supported: () => ({ ok: true as const }),
    listWindows: async () => {
      calls.push("list");
      return has ? [win(hwnd, "w" + hwnd)] : [];
    },
    attachable: async () => has,
    ancestors: async () => [],
    foregroundInfo: async () => ({ hwnd: 1, pid: 1, exe: "x" }),
    abort() {},
    close() {},
  };
}
const ev = (over: Partial<DesktopEvidence>): DesktopEvidence => ({ frameworks: [], cdpPortFromCmdline: null, cdp: null, uia: null, uiaOpaque: false, notes: [], ...over });
const rig = (cdpHas: boolean, uiaHas: boolean) => {
  const cdp = fake(CDP_HWND_BASE + 5, cdpHas);
  const uia = fake(42, uiaHas);
  return { cdp, uia, h: new HybridDesktopDriver(uia as unknown as DesktopDriver, cdp as unknown as CdpDriver) };
};

describe("hybrid driver order per app (mock)", () => {
  it("default without a plan: DevTools first, then UI Automation; the choice is recorded", async () => {
    const { h, uia } = rig(true, true);
    const ws = await h.listWindows({ exe: "app.exe" });
    expect(h.wayOf(ws[0]!)).toBe("electron-cdp");
    expect(uia.calls).toEqual([]);
    expect(h.lastChoice("C:\\x\\APP.exe")).toMatchObject({ way: "electron-cdp", order: ["electron-cdp", "uia"] });
  });

  it("a plan with only UI Automation never probes DevTools first", async () => {
    const { h, cdp, uia } = rig(true, true);
    const order = h.useOrderFromPlan("app.exe", planDesktop(ev({ frameworks: [{ framework: "winforms", score: 3, evidence: ["x"], note: "" }], uia: { windowTitle: "t", nodeCount: 40, byType: {}, editable: 1, buttons: 3, truncated: false } })));
    expect(order).toEqual(["uia"]);
    const ws = await h.listWindows({ exe: "app.exe" });
    expect(h.wayOf(ws[0]!)).toBe("uia");
    expect(cdp.calls).toEqual([]);
    expect(uia.calls).toEqual(["list"]);
    expect(h.lastChoice("app.exe")?.way).toBe("uia");
  });

  it("a plan that lists UI Automation first is followed, and a way the plan does not list is the last fallback", async () => {
    const a = rig(true, true);
    a.h.useOrder("app.exe", ["uia", "electron-cdp"]);
    expect(a.h.wayOf((await a.h.listWindows({ exe: "app.exe" }))[0]!)).toBe("uia");
    expect(a.cdp.calls).toEqual([]);
    const b = rig(true, false);
    b.h.useOrder("app.exe", ["uia"]);
    expect(b.h.wayOf((await b.h.listWindows({ exe: "app.exe" }))[0]!)).toBe("electron-cdp");
    expect(b.uia.calls).toEqual(["list"]);
  });

  it("orders are per program; other programs keep the default", () => {
    const { h } = rig(true, true);
    const plan = planDesktop(ev({ frameworks: [{ framework: "electron", score: 4, evidence: ["file resources/app.asar"], note: "" }] }));
    expect(h.useOrderFromPlan("one.exe", plan)[0]).toBe("electron-cdp");
    h.useOrder("two.exe", ["uia"]);
    expect(h.orderFor({ exe: "other.exe" })).toEqual(["electron-cdp", "uia"]);
    expect(h.orderFor({ exe: "C:\\p\\Two.EXE" })).toEqual(["uia", "electron-cdp"]);
    h.useOrder("two.exe", []);
    expect(h.orderFor({ exe: "two.exe" })).toEqual(["electron-cdp", "uia"]);
  });

  it("the screen readers (tree wake-up, clipboard copy, OCR) do not apply to a DevTools window", async () => {
    const { h } = rig(true, true);
    const w = (await h.listWindows({ exe: "app.exe" }))[0]!;
    await expect(h.ocrWindow(w)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(h.wakeAccessibility(w)).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });
});
