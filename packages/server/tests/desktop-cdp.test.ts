/**
 * The `electron-cdp` transport against a real Chromium window: a local fixture chat page (tests/fixtures/desktop/fixture-chat.ts, class:
 * LOCAL LIVE, not a real AI app) in its own Edge app window that THE TEST starts with --remote-debugging-port and a throwaway profile.
 *   HARNESS_DESKTOP_REAL=1 npx vitest run tests/desktop-cdp.test.ts
 * It never moves the OS focus (typing goes through DevTools). Only the Edge process this test started is ever killed.
 * Pure parts (key chords) run without a browser.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { CdpDriver, DesktopManager, HybridDesktopDriver, ProfileStore, UiaDriver, desktopControlFor, setDesktopManager, discoverDebugEndpoints, launchDebuggable, parseChord } from "../src/router/desktop/index.js";
import { contentLines } from "../src/router/desktop/heuristics.js";
import { edgePath, MODELS, PASSWORD_VALUE, startFixtureServer, type Fixture } from "./fixtures/desktop/fixture-chat.js";
import { endpointAnswers, tempProfileDir } from "../src/router/desktop/cdp-launch.js";
import { isFiller, LOADING_PAGE } from "../src/router/desktop/cdp-driver.js";

const REAL = process.env.HARNESS_DESKTOP_REAL === "1" && edgePath() !== null;

describe("parseChord", () => {
  it("reads chords, and refuses a key it does not know", () => {
    expect(parseChord("CTRL+SHIFT+O")).toMatchObject({ mods: 10, key: { code: "KeyO" } });
    expect(parseChord("ENTER").key.text).toBe("\r");
    expect(() => parseChord("CTRL+PRINTSCREEN")).toThrow(/not one Harness-Studio knows/);
  });
});

describe("a page that only fills the window", () => {
  it("is known by its address", () => {
    expect(["data:text/html,<body>", "about:blank", ""].map((u) => isFiller(u))).toEqual([true, true, true]);
    expect(["data:text/html,<body>", "about:blank"].map((u) => isFiller(u, u))).toEqual([true, true]);
    // A window the app fills by script has no address of its own, but a title.
    expect(isFiller("about:blank", "My chat")).toBe(false);
    expect(isFiller("chrome-error://chromewebdata/", "127.0.0.1")).toBe(true);
    expect(["http://127.0.0.1:60424/", "file:///C:/app/index.html", "app://main"].map((u) => isFiller(u))).toEqual([false, false, false]);
  });

  it("is no window yet: the app is still starting", async () => {
    const loading = { hwnd: 0, pid: 1, title: "", className: LOADING_PAGE, rect: [0, 0, 0, 0], visible: false, exePath: "a.exe", version: "" };
    const cdp = { supported: () => ({ ok: true, reason: "" }), listWindows: async () => [loading], hasEndpoint: async () => true } as unknown as CdpDriver;
    const uia = { supported: () => ({ ok: true, reason: "" }), listWindows: async () => [{ ...loading, className: "Chrome_WidgetWin_1", visible: true }] } as unknown as UiaDriver;
    expect(await new HybridDesktopDriver(uia, cdp).listWindows({ exe: "a.exe" })).toEqual([]);
  });
});

describe.skipIf(!REAL)("electron-cdp against a fixture chat in a real Edge window with a DevTools port (local live)", () => {
  let fx: Fixture;
  let pid = 0;
  let port = 0;
  let dir = "";
  const req = (text: string): HarnessModelRequest => ({ model: "x", system: "", tools: [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } as never }], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text }] }] });
  let manager: DesktopManager;
  let hybrid: HybridDesktopDriver;
  let profiles: ProfileStore;
  const fixtureWindow = async () => (await hybrid.listWindows({ exe: "msedge.exe" })).find((x) => x.title === "Fixture Chat")!;

  beforeAll(async () => {
    fx = await startFixtureServer();
    dir = tempProfileDir("vel-cdp-test-");
    const r = await launchDebuggable({ exePath: edgePath()!, args: ["--app=http://127.0.0.1:" + fx.port + "/", "--user-data-dir=" + dir, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=900,760", "--window-position=60,40"], onChild: (p) => { pid = p; } });
    expect(r.ok, r.reason).toBe(true);
    port = r.port!;
    const cdp = new CdpDriver();
    cdp.remember("msedge.exe", { port, pid, exe: "msedge.exe" });
    hybrid = new HybridDesktopDriver(new UiaDriver(), cdp);
    profiles = new ProfileStore(path.join(dir, "desktop-profiles.json"));
    const allowed = new Set<string>(["fixture-chat"]);
    manager = new DesktopManager({
      driver: hybrid, profiles,
      grants: { allowed: (id) => allowed.has(id), set: (id, on) => void (on ? allowed.add(id) : allowed.delete(id)) },
      apps: () => [{ id: "fixture-chat", name: "Fixture Chat", exe: "msedge.exe", installed: true, running: true, desktop: {} }],
      unsafeAllowExes: ["msedge"],
      hostChain: async () => [{ pid: process.pid, exe: "node.exe" }],
      pickWindow: (ws) => ws.find((w) => w.title === "Fixture Chat" && w.visible) ?? null,
    });
  }, 120_000);

  afterAll(async () => {
    hybrid?.close();
    if (pid !== 0) { try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 500));
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* temp cleaner */ }
    await fx?.close();
  });

  it("finds the debug port from the process command line, without being told", async () => {
    const found = await discoverDebugEndpoints({ exe: "msedge.exe" });
    expect(found.some((e) => e.port === port)).toBe(true);
  }, 60_000);

  it("snapshot: generic roles, no password field or value, text vs chrome", async () => {
    const w = await fixtureWindow();
    expect(hybrid.wayOf(w)).toBe("electron-cdp");
    const snap = await hybrid.snapshot(w);
    expect(JSON.stringify(snap.nodes)).not.toContain(PASSWORD_VALUE);
    expect(snap.nodes.some((n) => n.type === "Edit" && /password/i.test(n.name))).toBe(false);
    expect(snap.nodes.find((n) => n.automationId === "msg")).toMatchObject({ type: "Edit", name: "Message", readOnly: false });
    expect(snap.nodes.find((n) => n.name === "Send")).toMatchObject({ type: "Button", enabled: false });
    expect(contentLines(snap.nodes)).toContain("How can I help today?");
  }, 60_000);

  it("calibrates over DevTools: PONG round trip, profile stored with way electron-cdp, exactly one message sent", async () => {
    const result = await manager.connect("fixture-chat");
    expect(result.ok, result.reason).toBe(true);
    expect(result.reply).toBe("PONG");
    const profile = profiles.get("fixture-chat")!;
    expect(profile).toMatchObject({ way: "electron-cdp", send: { method: "enter" } });
    expect(profile.input).toMatchObject({ type: "Edit", name: "Message", automationId: "msg" });
    expect(fx.events.filter((e) => e.type === "sent").map((e) => e.text)).toEqual(["Reply with exactly one word: PONG"]);
    for (const bad of ["Send", "Regenerate", "New chat", PASSWORD_VALUE]) expect(result.reply).not.toContain(bad);
    expect(manager.view()[0]!.way).toMatchObject({ way: "electron-cdp" });
    expect(fx.events.some((e) => e.type === "key" && e.key === "Enter")).toBe(true);
  }, 180_000);

  it("works from the stored profile and takes the reply's <tool_call> as data", async () => {
    fx.setReply(() => 'Writing it.\n<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"hi"}}</tool_call>');
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const e of manager.stream("fixture-chat", req("create a.txt containing hi"), new AbortController().signal)) events.push(e as never);
    const call = events.find((e) => e.type === "tool-call") as { name: string; argsDelta: string } | undefined;
    expect(call?.name).toBe("Write");
    expect(JSON.parse(call!.argsDelta)).toEqual({ file_path: "a.txt", content: "hi" });
    expect(events.filter((e) => e.type === "tool-call").length).toBe(1);
    fx.setReply((p) => (/exactly one word: PONG/i.test(p) ? "PONG" : "Fixture reply: ok"));
  }, 180_000);

  it("the driver itself refuses Regenerate", async () => {
    const w = await fixtureWindow();
    const snap = await hybrid.snapshot(w);
    const regen = snap.nodes.find((n) => n.type === "Button" && n.name === "Regenerate")!;
    await expect(hybrid.invoke(w, snap.seq, regen.id)).rejects.toMatchObject({ code: "REFUSED" });
    expect(fx.events.some((e) => e.type === "regenerate-click")).toBe(false);
  }, 60_000);

  it("the second way (value setter) types too, a non-empty box is never overwritten, the box can be cleared, a stale snapshot is refused", async () => {
    const w = await fixtureWindow();
    let snap = await hybrid.snapshot(w);
    const input = snap.nodes.find((n) => n.automationId === "msg")!;
    expect(await hybrid.insert(w, snap.seq, input.id, "second way text", "paste")).toMatchObject({ method: "paste", clipboardRestored: true });
    expect(await hybrid.readValue(snap.seq, input.id)).toBe("second way text");
    await expect(hybrid.insert(w, snap.seq, input.id, "overwrite", "value")).rejects.toMatchObject({ code: "NOT_EMPTY" });
    expect(await hybrid.clear(snap.seq, input.id)).toBe(true);
    expect(await hybrid.readValue(snap.seq, input.id)).toBe("");
    const old = snap.seq;
    snap = await hybrid.snapshot(w);
    await expect(hybrid.readValue(old, input.id)).rejects.toMatchObject({ code: "STALE" });
  }, 60_000);

  it("starts a new chat, lists the models without choosing any, and selects one verified", async () => {
    setDesktopManager(manager);
    const control = desktopControlFor("fixture-chat")!;
    const before = fx.events.filter((e) => e.type === "newchat").length;
    const session = await control.newSession({ title: "check" });
    expect(session.fresh).toBe(true);
    expect(fx.events.filter((e) => e.type === "newchat").length).toBe(before + 1);
    const clicks = fx.events.filter((e) => e.type === "select" || e.type === "locked-click").length;
    const models = (await control.listModels())!;
    expect(models.map((m) => m.id)).toEqual(MODELS.map((m) => m.id));
    expect(models.filter((m) => !m.usable).map((m) => m.id)).toEqual(["Omega Ultra"]);
    expect(models.filter((m) => m.selected).map((m) => m.id)).toEqual(["Alpha"]);
    expect(fx.events.filter((e) => e.type === "select" || e.type === "locked-click").length).toBe(clicks);
    expect(await control.select({ model: "Beta Pro" })).toMatchObject({ ok: true, selected: "Beta Pro" });
    expect((await control.select({ model: "Omega Ultra" })).ok).toBe(false);
    expect(fx.events.some((e) => e.type === "locked-click")).toBe(false);
    await control.select({ model: "Alpha" });
  }, 240_000);

  it("a program with no DevTools port gives no CDP windows (the hybrid then uses UI Automation)", async () => {
    expect(await new CdpDriver().listWindows({ exe: "definitely-not-running.exe" })).toEqual([]);
    expect(await hybrid.listWindows({ exe: "definitely-not-running.exe" })).toEqual([]);
  }, 60_000);

  it("a second launch of a running program is reported honestly and the running copy is not killed", async () => {
    const r = await launchDebuggable({ exePath: edgePath()!, alreadyRunning: true, waitMs: 6000, args: ["--user-data-dir=" + dir, "--no-first-run"] });
    expect(["NOT_DEBUGGABLE", "launched"]).toContain(r.status);
    if (r.status === "NOT_DEBUGGABLE") expect(r.reason).toMatch(/did not close your running copy/);
    // The running copy still answers on its port (the launcher pid itself may be a stub that already handed over).
    expect(await endpointAnswers(port)).toBe(true);
  }, 60_000);
});
