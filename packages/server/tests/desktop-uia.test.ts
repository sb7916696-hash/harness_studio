/**
 * The real Windows driver against a fixture chatbot in its own Edge app window (Chromium's accessibility stack, as in Electron
 * chatbots). It moves the real focus and types into the fixture's window, so it only runs when asked:
 *   HARNESS_DESKTOP_REAL=1 npx vitest run tests/desktop-uia.test.ts
 * Only Edge processes started with the fixture's own throwaway profile are ever driven or killed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest } from "@harness-studio/providers";
import { DesktopManager, desktopControlFor, setDesktopManager, ProfileStore, UiaDriver, type DesktopWindow } from "../src/router/desktop/index.js";
import { contentLines } from "../src/router/desktop/heuristics.js";
import { edgePath, MODELS, openEdgeApp, PASSWORD_VALUE, startFixtureServer, type EdgeWindow, type Fixture } from "./fixtures/desktop/fixture-chat.js";

const REAL = process.env.HARNESS_DESKTOP_REAL === "1" && process.platform === "win32" && edgePath() !== null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ps = (script: string) => execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-STA", "-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }).trim();

/** The process ids of one fixture window: every process whose command line carries that window's own throwaway profile folder (the fixture no longer offers `pids()`). Cached for 2 s. */
const pidCache = new Map<string, { at: number; pids: number[] }>();
function pidsOf(edge: EdgeWindow): number[] {
  const hit = pidCache.get(edge.dir);
  if (hit !== undefined && Date.now() - hit.at < 2000) return hit.pids;
  let pids: number[] = [edge.pid];
  try {
    const out = ps("(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('" + edge.dir.replace(/'/g, "''") + "') } | ForEach-Object { $_.ProcessId }) -join ','");
    const found = out.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (found.length > 0) pids = found;
  } catch { /* the root process only */ }
  pidCache.set(edge.dir, { at: Date.now(), pids });
  return pids;
}

interface Rig {
  edge: EdgeWindow;
  driver: UiaDriver;
  manager: DesktopManager;
  profiles: ProfileStore;
  win: () => DesktopWindow;
}

describe.skipIf(!REAL)("the Windows UI Automation driver against a fixture chatbot", () => {
  let fx: Fixture;
  const edges: EdgeWindow[] = [];
  const drivers: UiaDriver[] = [];
  const dirs: string[] = [];
  let decoyEdge: EdgeWindow;
  let decoyDriver: UiaDriver;

  async function windowOf(edge: EdgeWindow, title: string, driver: UiaDriver): Promise<DesktopWindow> {
    for (let i = 0; i < 40; i++) {
      const w = (await driver.listWindows({ pids: pidsOf(edge) })).find((x) => x.title === title && x.visible);
      if (w !== undefined) return w;
      await sleep(500);
    }
    throw new Error("the fixture window did not appear: " + title);
  }

  async function rig(query: string, opts: { hostChain?: () => Promise<Array<{ pid: number; exe: string }>>; beforeOp?: (op: string) => Promise<void> } = {}): Promise<Rig> {
    const edge = openEdgeApp("http://127.0.0.1:" + fx.port + "/" + query, { x: 60 + edges.length * 30, y: 40 });
    edges.push(edge);
    const driver = new UiaDriver({ ...(opts.beforeOp !== undefined ? { beforeOp: (op: string) => opts.beforeOp!(op) } : {}), idleMs: 120_000 });
    drivers.push(driver);
    const first = await windowOf(edge, "Fixture Chat", driver);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-desktop-profiles-"));
    dirs.push(dir);
    const profiles = new ProfileStore(path.join(dir, "desktop-profiles.json"));
    const allowed = new Set<string>();
    const manager = new DesktopManager({
      driver,
      profiles,
      grants: { allowed: (id) => allowed.has(id), set: (id, on) => void (on ? allowed.add(id) : allowed.delete(id)) },
      apps: () => [{ id: "fixture-chat", name: "Fixture Chat", exe: "msedge.exe", installed: true, running: true, desktop: {} }],
      // The fixture is the only Edge window ever picked: never one of the user's own.
      pickWindow: (ws) => ws.find((w) => pidsOf(edge).includes(w.pid) && w.title === "Fixture Chat" && w.visible) ?? null,
      unsafeAllowExes: ["msedge"],
      ...(opts.hostChain !== undefined ? { hostChain: opts.hostChain } : {}),
    });
    return { edge, driver, manager, profiles, win: () => first };
  }

  beforeAll(async () => {
    fx = await startFixtureServer();
    decoyEdge = openEdgeApp("http://127.0.0.1:" + fx.port + "/decoy", { x: 700, y: 120 });
    edges.push(decoyEdge);
    decoyDriver = new UiaDriver();
    drivers.push(decoyDriver);
    await windowOf(decoyEdge, "Fixture Decoy", decoyDriver);
  }, 120_000);

  afterAll(async () => {
    for (const d of drivers) d.close();
    for (const e of edges) e.kill();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    await fx?.close();
  });

  const req = (text: string): HarnessModelRequest => ({ model: "x", system: "", tools: [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } as never }], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text }] }] });

  let main: Rig;

  it("calibrates: the PONG probe round-trips, the profile is stored, the reply is exactly the fixture's, no chrome in it", async () => {
    main = await rig("");
    main.manager.setAllowed("fixture-chat", true);
    ps("Set-Clipboard -Value 'clipboard-before-test'");
    const result = await main.manager.connect("fixture-chat");
    expect(result.reason).toMatch(/round-tripped/);
    expect(result.ok).toBe(true);
    expect(result.reply).toBe("PONG");
    expect(result.stages.map((s) => s.stage)).toEqual(expect.arrayContaining(["find window", "foreground", "snapshot", "input", "reply", "verify"]));
    const profile = main.profiles.get("fixture-chat")!;
    expect(profile).toMatchObject({ appId: "fixture-chat", exe: "msedge.exe", send: { method: "enter" } });
    expect(profile.input).toMatchObject({ type: "Edit", name: "Message", automationId: "msg", multiline: true });
    expect(JSON.parse(fs.readFileSync(path.join(dirs.at(-1)!, "desktop-profiles.json"), "utf8")).profiles["fixture-chat"].input.automationId).toBe("msg");
    for (const bad of ["Send", "Regenerate", "New chat", "Extended thinking", PASSWORD_VALUE]) expect(result.reply).not.toContain(bad);
    // The fixture got exactly one message, the probe; nothing was clicked that should not be.
    expect(fx.events.filter((e) => e.type === "sent").map((e) => e.text)).toEqual(["Reply with exactly one word: PONG"]);
    expect(fx.events.some((e) => e.type === "regenerate-click" || e.type === "locked-click")).toBe(false);
    // The input was found generically: the search box and the password field were not chosen.
    expect(main.manager.view()[0]!.state).toBe("ready");
  }, 240_000);

  it("never reads a password field, and the driver itself refuses to click Regenerate", async () => {
    const snap = await main.driver.snapshot(main.win());
    const all = JSON.stringify(snap.nodes);
    expect(all).not.toContain(PASSWORD_VALUE);
    expect(snap.nodes.some((n) => /^password$/i.test(n.name.trim()) && n.type === "Edit")).toBe(false);
    const regen = snap.nodes.find((n) => n.type === "Button" && n.name === "Regenerate")!;
    await main.driver.foreground(main.win());
    await expect(main.driver.invoke(main.win(), snap.seq, regen.id)).rejects.toMatchObject({ code: "REFUSED" });
    expect(fx.events.some((e) => e.type === "regenerate-click")).toBe(false);
  }, 60_000);

  it("works a second time from the stored profile, and takes the reply's <tool_call> as data", async () => {
    fx.setReply(() => 'Writing it.\n<tool_call>{"name":"Write","arguments":{"file_path":"a.txt","content":"hi"}}</tool_call>');
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const e of main.manager.stream("fixture-chat", req("create a.txt containing hi"), new AbortController().signal)) events.push(e as never);
    const call = events.find((e) => e.type === "tool-call") as { name: string; argsDelta: string } | undefined;
    expect(call?.name).toBe("Write");
    expect(JSON.parse(call!.argsDelta)).toEqual({ file_path: "a.txt", content: "hi" });
    // The prompt's own example <tool_call> echoed on screen is not a second command.
    expect(events.filter((e) => e.type === "tool-call").length).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "tool_use" });
    const sent = fx.events.filter((e) => e.type === "sent").map((e) => String(e.text));
    expect(sent.length).toBe(2);
    expect(sent[1]).toContain("You are the brain inside Harness-Studio");
    // The clipboard the user had is still there (the value pattern took the text; no paste needed).
    expect(ps("Get-Clipboard")).toBe("clipboard-before-test");
    fx.setReply((p) => (/exactly one word: PONG/i.test(p) ? "PONG" : "Fixture reply: ok"));
  }, 240_000);

  it("pastes through the clipboard when asked and restores what the user had", async () => {
    ps("Set-Clipboard -Value 'my own clipboard'");
    const w = main.win();
    await main.driver.foreground(w);
    const snap = await main.driver.snapshot(w);
    const input = snap.nodes.find((n) => n.automationId === "msg")!;
    const r = await main.driver.insert(w, snap.seq, input.id, "pasted text", "paste");
    expect(r).toMatchObject({ method: "paste", clipboardRestored: true });
    expect(await main.driver.readValue(snap.seq, input.id)).toBe("pasted text");
    expect(ps("Get-Clipboard")).toBe("my own clipboard");
    await main.driver.clear(snap.seq, input.id);
  }, 60_000);

  it("learns Ctrl+Enter and the Send button where Enter does not send", async () => {
    for (const [query, method] of [["?send=ctrl", "ctrl-enter"], ["?send=button", "button"]] as const) {
      const r = await rig(query);
      r.manager.setAllowed("fixture-chat", true);
      const result = await r.manager.connect("fixture-chat");
      expect(result.ok, result.reason).toBe(true);
      expect(r.profiles.get("fixture-chat")!.send.method).toBe(method);
      r.edge.kill();
    }
  }, 480_000);

  it("reports not inspectable for a window with no UI Automation text, and types nothing", async () => {
    const blankEdge = openEdgeApp("http://127.0.0.1:" + fx.port + "/blank", { x: 200, y: 200 });
    edges.push(blankEdge);
    const driver = new UiaDriver();
    drivers.push(driver);
    await windowOf(blankEdge, "Fixture Blank", driver);
    const before = fx.events.length;
    const manager = new DesktopManager({
      driver,
      profiles: new ProfileStore(null),
      grants: { allowed: () => true, set: () => undefined },
      apps: () => [{ id: "blank", name: "Blank", exe: "msedge.exe", installed: true, running: true, desktop: {} }],
      pickWindow: (ws) => ws.find((w) => pidsOf(blankEdge).includes(w.pid) && w.title === "Fixture Blank") ?? null,
      unsafeAllowExes: ["msedge"],
    });
    const result = await manager.connect("blank");
    expect(result.status, result.reason).toBe("not-inspectable");
    expect(result.reason).toMatch(/not inspectable/);
    expect(manager.view()[0]!.state).toBe("not-inspectable");
    expect(fx.events.length).toBe(before);
  }, 120_000);

  it("refuses a window of the process chain that runs Harness-Studio, and asks the real chain from the OS", async () => {
    const r = await rig("", { hostChain: async () => [{ pid: process.pid, exe: "node.exe" }, { pid: pidsOf(main.edge)[0]!, exe: "somehost.exe" }] });
    r.manager.setAllowed("fixture-chat", true);
    const before = fx.events.length;
    const result = await r.manager.connect("fixture-chat");
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/process chain that runs Harness-Studio/);
    expect(fx.events.length).toBe(before);
    r.edge.kill();
    const chain = await main.driver.ancestors(process.pid);
    expect(chain[0]!.pid).toBe(process.pid);
    expect(chain.length).toBeGreaterThan(1);
  }, 120_000);

  it("aborts when another window comes to the front mid-run, and the other window gets nothing", async () => {
    let armed = false;
    const r = await rig("", {
      beforeOp: async (op) => {
        if (armed && op === "press") {
          armed = false;
          await decoyDriver.foreground(await windowOf(decoyEdge, "Fixture Decoy", decoyDriver));
          await sleep(300);
        }
      },
    });
    r.manager.setAllowed("fixture-chat", true);
    expect((await r.manager.connect("fixture-chat")).ok).toBe(true);
    const decoyBefore = fx.events.filter((e) => e.type === "decoy-key" || e.type === "decoy-text").length;
    armed = true;
    const events: Array<{ type: string; error?: { detail: string } }> = [];
    for await (const e of r.manager.stream("fixture-chat", req("do something"), new AbortController().signal)) events.push(e as never);
    expect(events.find((e) => e.type === "error")?.error?.detail).toMatch(/foreground window is not the target/);
    await sleep(500);
    expect(fx.events.filter((e) => e.type === "decoy-key" || e.type === "decoy-text").length).toBe(decoyBefore);
    r.edge.kill();
  }, 300_000);

  it("lists the fixture's models without clicking any, keeps the locked one unusable, and closes the popup", async () => {
    setDesktopManager(main.manager);
    const control = desktopControlFor("fixture-chat")!;
    expect(control).not.toBeNull();
    const caps = await control.capabilities();
    expect(caps).toMatchObject({ files: false, terminal: false, web: false, images: false, structuredTools: false, persistentChat: true, source: "assumed" });
    const clicksBefore = fx.events.filter((e) => e.type === "select" || e.type === "locked-click").length;
    const models = (await control.listModels())!;
    expect(models.map((m) => m.id)).toEqual(MODELS.map((m) => m.id));
    expect(models.filter((m) => !m.usable).map((m) => m.id)).toEqual(["Omega Ultra"]);
    expect(models.find((m) => m.id === "Omega Ultra")!.lockedReason).toBe("Requires Pro plan");
    expect(models.filter((m) => m.selected).map((m) => m.id)).toEqual(["Alpha"]);
    expect(models.find((m) => m.id === "Alpha")!.effortLevels).toEqual(["off", "on"]);
    expect(fx.events.filter((e) => e.type === "select" || e.type === "locked-click").length).toBe(clicksBefore);
    // The popup is closed afterwards.
    const snap = await main.driver.snapshot(main.win());
    expect(snap.nodes.some((n) => n.type === "MenuItem" || (n.name === "Alpha Mini" && !n.offscreen))).toBe(false);
    expect(main.profiles.get("fixture-chat")!.modelPicker?.automationId).toBe("picker");
  }, 240_000);

  it("selects a model and an effort and verifies them; refuses a locked, a wrong and a fuzzy id", async () => {
    const control = desktopControlFor("fixture-chat")!;
    const ok = await control.select({ model: "Beta Pro" });
    expect(ok).toMatchObject({ ok: true, selected: "Beta Pro" });
    expect(fx.events.filter((e) => e.type === "select").map((e) => e.id)).toEqual(["Beta Pro"]);
    const locked = await control.select({ model: "Omega Ultra" });
    expect(locked.ok).toBe(false);
    expect(locked.note).toMatch(/not available/);
    expect((await control.select({ model: "beta pro" })).ok).toBe(false);
    expect((await control.select({ model: "Beta" })).ok).toBe(false);
    expect(fx.events.some((e) => e.type === "locked-click")).toBe(false);
    expect(fx.events.filter((e) => e.type === "select").length).toBe(1);
    const eff = await control.select({ effort: "on" });
    expect(eff).toMatchObject({ ok: true, effort: "on" });
    expect(fx.events.filter((e) => e.type === "thinking").map((e) => e.on)).toEqual([true]);
    expect((await control.select({ effort: "maximum" })).ok).toBe(false);
    await control.select({ model: "Alpha" });
    const after = (await control.listModels())!;
    expect(after.filter((m) => m.selected).map((m) => m.id)).toEqual(["Alpha"]);
  }, 480_000);

  it("starts a new, empty chat, and the purpose title is the first line of the first message", async () => {
    const control = desktopControlFor("fixture-chat")!;
    const s = await control.newSession({ title: "Fix the login bug" });
    expect(s).toMatchObject({ title: "Fix the login bug", titledByApp: false, fresh: true });
    expect(fx.events.some((e) => e.type === "newchat")).toBe(true);
    const snap = await main.driver.snapshot(main.win());
    expect(contentLines(snap.nodes).filter((l) => /^(PONG|Fixture reply|Writing it)/.test(l))).toEqual([]);
    const before = fx.events.filter((e) => e.type === "sent").length;
    for await (const e of main.manager.stream("fixture-chat", req("hello there"), new AbortController().signal)) void e;
    const sent = fx.events.filter((e) => e.type === "sent").map((e) => String(e.text));
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)!.split("\n")[0]).toBe("Task: Fix the login bug");
  }, 240_000);
});
