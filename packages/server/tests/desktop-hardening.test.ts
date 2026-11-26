/**
 * F11 (security plan): the reach of desktop control. Mock only: an in-memory driver, no window, no program, no prompt to anything.
 */
import { describe, expect, it } from "vitest";
import { reconcile } from "../src/autopilot/run.js";
import type { AutopilotDeps, AutopilotState } from "../src/autopilot/types.js";
import { RouterSettings } from "../src/router/index.js";
import { DesktopManager, ProfileStore, type DesktopDriver, type DesktopWindow, type UiaNode } from "../src/router/desktop/index.js";
import { SettingsController } from "../src/settings.js";
import { freshDir } from "./helpers.js";

function fakeDriver(exe = "fakechat.exe", passwordField = false) {
  const calls: string[] = [];
  let gate: Promise<void> | null = null;
  let aborted = 0;
  const win: DesktopWindow = { hwnd: 1, pid: 9001, title: "Fake", className: "X", rect: [0, 0, 900, 700], visible: true, exePath: "C:\\fake\\" + exe, version: "1" };
  const base = { automationId: "", className: "", enabled: true, offscreen: false, depth: 1 };
  const nodes: UiaNode[] = [
    { ...base, id: "t", type: "Text", name: "How can I help?", rect: [10, 100, 800, 120], focusable: false },
    { ...base, id: "in", type: "Edit", name: "Message", automationId: "msg", value: "", readOnly: false, rect: [10, 600, 800, 690], focusable: true },
  ];
  const note = <T>(op: string, value: T) => { calls.push(op); return Promise.resolve(value); };
  const fg = { hwnd: 1, pid: 9001, exe };
  const driver: DesktopDriver = {
    supported: () => ({ ok: true }),
    listWindows: () => note("listWindows", [win]),
    ancestors: () => note("ancestors", [{ pid: 1, exe: "node.exe" }]),
    foregroundInfo: () => note("foregroundInfo", fg),
    foreground: () => note("foreground", { ok: true, foreground: fg }),
    snapshot: async () => {
      calls.push("snapshot");
      await gate;
      return { seq: calls.length, hwnd: 1, title: "Fake", rect: win.rect, nodes, truncated: false, walked: 2, ...(passwordField ? { passwordField: true } : {}) };
    },
    readValue: () => note("readValue", ""),
    insert: () => note("insert", { method: "value" as const, clipboardRestored: true }),
    clear: () => note("clear", true),
    press: () => note("press", undefined),
    invoke: () => note("invoke", "x"),
    expand: () => note("expand", "x"),
    abort: () => { aborted += 1; },
    close: () => undefined,
  };
  return { driver, calls, aborted: () => aborted, hold: () => { let open!: () => void; gate = new Promise<void>((r) => { open = r; }); return () => open(); } };
}

const typed = (calls: string[]) => calls.filter((c) => c === "insert" || c === "press" || c === "invoke");

function manager(driver: DesktopDriver, exe = "fakechat.exe", allowed: () => boolean = () => true) {
  return new DesktopManager({ driver, profiles: new ProfileStore(null), grants: { allowed, set: () => undefined }, apps: () => [{ id: "fakechat", name: "Fake", exe, installed: true, running: true, desktop: {} }], timing: { pollMs: 10, quietMs: 40, replyTimeoutMs: 300, settleMs: 0 } });
}

const settingsAt = (dir: string) => new RouterSettings(new SettingsController({ workspaceRoot: dir, userHome: dir, isProjectTrusted: () => false, log: () => undefined }));

describe("F11: default consent is for registry apps only, with one saved off switch", () => {
  it("allows registry desktop apps by default; any other app only after its own switch is set", () => {
    const rs = settingsAt(freshDir());
    expect(rs.desktopAllowed("chatgpt")).toBe(true);
    expect(rs.desktopAllowed("unknown-scanned-app")).toBe(false);
    // In the registry, but with no desktop entry.
    expect(rs.desktopAllowed("vscode")).toBe(false);
    rs.setDesktopAllowed("unknown-scanned-app", true);
    expect(rs.desktopAllowed("unknown-scanned-app")).toBe(true);
  });

  it("the off switch is saved and beats every per-app choice", () => {
    const dir = freshDir();
    const rs = settingsAt(dir);
    rs.setDesktopAllowed("unknown-scanned-app", true);
    rs.setDesktopConsent(false);
    const again = settingsAt(dir);
    expect(again.desktopConsent).toBe(false);
    expect(again.desktopAllowed("chatgpt")).toBe(false);
    expect(again.desktopAllowed("unknown-scanned-app")).toBe(false);
  });
});

describe("F11: refused programs", () => {
  const names = ["code", "Cursor", "windsurf", "devenv", "idea64", "powershell_ise", "taskmgr", "regedit", "mmc", "putty", "winscp", "mstsc", "1Password", "KeePass", "KeePassXC", "Bitwarden", "chromium", "tor", "librewolf", "msedgewebview2", "wslhost", "claude", "claude-code", "Claude Desktop", "AnthropicClaude", "outlook", "thunderbird"];

  it.each(names)("refuses %s, and never lists or attaches to its windows", async (name) => {
    const f = fakeDriver(name + ".exe");
    const m = manager(f.driver, name + ".exe");
    await expect(m.assertDrivable("fakechat", "C:\\x\\" + name + ".exe", [])).rejects.toMatchObject({ code: "REFUSED" });
    f.calls.length = 0;
    const r = await m.connect("fakechat");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/refused/);
    expect(f.calls).not.toContain("listWindows");
    expect(typed(f.calls)).toEqual([]);
  });

  it("does not refuse an ordinary chat app", async () => {
    await expect(manager(fakeDriver().driver).assertDrivable("fakechat", "fakechat.exe", [])).resolves.toBeUndefined();
  });

  it("types nothing into a window that shows a password field, on every way in", async () => {
    const f = fakeDriver("fakechat.exe", true);
    const m = manager(f.driver);
    expect(await m.inspect("fakechat")).toMatchObject({ connectability: "UNCONNECTABLE", reason: expect.stringMatching(/password field/) });
    expect((await m.connect("fakechat")).reason).toMatch(/password field/);
    expect(await m.humanLike("fakechat", "hello")).toMatchObject({ ok: false, failure: "refused" });
    await expect(m.driver.snapshot((await m.driver.listWindows({ exe: "fakechat.exe" }))[0]!)).rejects.toMatchObject({ code: "REFUSED" });
    expect(typed(f.calls)).toEqual([]);
  });
});

describe("F11: the off switch counts at once", () => {
  it("stops a running job and does not start a queued one", async () => {
    const f = fakeDriver();
    let on = true;
    const m = manager(f.driver, "fakechat.exe", () => on);
    const release = f.hold();
    const first = m.connect("fakechat");
    const second = m.connect("fakechat");
    await new Promise((r) => setTimeout(r, 30));
    // Flipped from outside the manager (as the autopilot's consent route does).
    on = false;
    await new Promise((r) => setTimeout(r, 300));
    expect(f.aborted()).toBeGreaterThan(0);
    release();
    expect((await first).ok).toBe(false);
    expect((await second).ok).toBe(false);
    expect(typed(f.calls)).toEqual([]);
  });

  it("an autopilot run leaves the remaining apps alone once it is switched off", async () => {
    let consent = true;
    const touched: string[] = [];
    const row = (id: string) => ({ id, name: id, installed: true, running: true, allowed: true, ready: false });
    const deps = {
      now: () => Date.now(), log: () => undefined, stateFile: null,
      scanApps: async () => ({ apps: [], agents: [] }),
      inventory: async () => [],
      benchmarks: { lastAttemptAt: () => Date.now(), hasScore: () => true, refresh: async () => ({ refreshed: [], errors: {}, skipped: true }) },
      level: () => ({ level: "medium", basis: "benchmark", unmeasured: false }),
      connections: { view: () => [], connect: async () => undefined },
      desktop: {
        list: async () => [row("a"), row("b")],
        inspect: async (id: string) => { touched.push("inspect " + id); return null; },
        connect: async (id: string) => { touched.push("connect " + id); consent = false; return { ok: true, reason: "ok" }; },
      },
      desktopConsent: () => consent,
      brain: async () => ({ enabled: false, healthy: null, note: "off" }),
    } as unknown as AutopilotDeps;
    const state: AutopilotState = { lastRunAt: null, apps: {}, models: {}, stepSuccess: {}, sourceFailures: {}, desktopAttempts: {}, lastReport: null } as unknown as AutopilotState;
    await reconcile(deps, state, {}, { trigger: "manual", signal: new AbortController().signal });
    expect(touched).toEqual(["inspect a", "connect a"]);
  });
});
