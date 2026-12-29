/** What is in the way of an app is always said with something to do about it; an app that works, or whose other way works, is not listed. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { askForHelp } from "../src/agents.js";
import { whyNoRows } from "../src/desktop-scan.js";
import { blockerOfCli, blockerOfWindow, blockersOf, noteFault, releaseVersion, reportOf, type BlockerFacts } from "../src/router/blockers.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => { for (const a of apps) await a.app.close(); });

type Win = Parameters<typeof blockerOfWindow>[0];
type Cli = Parameters<typeof blockerOfCli>[0];
const win = (code: string | undefined, reason: string, over: Partial<Win> = {}): Win => ({ id: "copilot", name: "Copilot", installed: true, allowed: true, running: false, state: "failed", lastConnect: { ok: false, status: "failed", reason, at: 1, stages: [], ...(code !== undefined ? { code } : {}) }, ...over });
const cli = (state: Cli["state"], over: Partial<Cli> = {}): Cli => ({ agentId: "codex", name: "Codex", state, note: "", tried: [], at: 1, ...over } as Cli);
const facts = (over: Partial<BlockerFacts> = {}): BlockerFacts => ({ hasBrain: true, desktopConsent: true, platform: { ok: true }, scanned: true, scanning: false, powershell: null, agents: [{ id: "codex", name: "Codex", path: "C:\\x\\codex.cmd", ready: true }], connections: [], windows: [], mayUseCli: () => true, faults: [], ...over });

describe("a desktop app that did not connect", () => {
  it.each([
    ["NOT_RUNNING", "not running: no visible window of x.exe", "no open window", "Open Copilot"],
    ["NO_INPUT", "no message box found in the window: nothing was typed", "no message box", "sign in"],
    ["NOT_INSPECTABLE", "not inspectable", "can be read", "Close Copilot completely"],
    ["UNREADABLE", "the reply cannot be read", "can be read", "Close Copilot completely"],
    ["REFUSED", "refused: the window of x.exe shows a password field", "sign-in screen", "Sign in to Copilot yourself"],
    ["LIMIT", "the app refused to answer: its window says \"limit\"", "allowance is used up", "Wait until it resets"],
    ["NO_MODEL", "the app cannot use the model", "model chosen", "Choose another model"],
    ["START", "could not start PowerShell: EACCES", "PowerShell", "Protection history"],
    ["TIMEOUT", "it was not ready after 60 s", "too slow", "Close heavy programs"],
    ["NOT_RUNNING", "not running (starting it failed: its program is no longer at C:\\x.exe)", "not found where it was", "Scan system"],
    ["ERROR", "socket hang up", "could not be connected", "copy the report"],
    [undefined, "HTTP 500", "could not be connected", "copy the report"],
  ])("%s: says what and what to do", (code, reason, what, fix) => {
    const b = blockerOfWindow(win(code, reason))!;
    expect(b.what).toContain(what);
    expect(b.fix).toContain(fix);
    // The app's own words are never lost.
    expect(b.said).toBe(reason);
  });

  it("one that runs without a window is not told to be started", () => {
    expect(blockerOfWindow(win("NOT_RUNNING", "no visible window", { running: true }))!.fix).toContain("tray");
  });

  it("nothing is said of one that is connected, off, not installed, being tried, or stopped by the user", () => {
    const failed = win("NO_INPUT", "x");
    expect(blockerOfWindow({ ...failed, lastConnect: null })).toBeNull();
    expect(blockerOfWindow({ ...failed, lastConnect: { ...failed.lastConnect!, ok: true } })).toBeNull();
    expect(blockerOfWindow({ ...failed, lastConnect: { ...failed.lastConnect!, status: "stopped" } })).toBeNull();
    for (const over of [{ allowed: false }, { installed: false }, { state: "calibrating" as const }]) expect(blockerOfWindow({ ...failed, ...over })).toBeNull();
  });
});

describe("a command line that does not work", () => {
  it.each([
    [cli("not signed in"), "not signed in", "Run `codex` once in a terminal and sign in"],
    [cli("quota exhausted"), "allowance is used up", "Wait until it resets"],
    [cli("quota exhausted", { blocked: "needs-payment" }), "no credit", "Add credit"],
    [cli("busy"), "could not reach its service", "internet"],
    [cli("busy", { relayDown: true }), "is not running", "Start that program"],
    [cli("no way found", { note: "Not found on this device any more." }), "no longer on this computer", "Install it again"],
    [cli("no way found", { note: "gave no correct answer" }), "no correct answer", "Run `codex` once"],
    [cli("interactive only"), "can't take a prompt", "desktop app"],
  ])("%#", (c, what, fix) => {
    const b = blockerOfCli(c, "C:\\x\\codex.cmd")!;
    expect(b.what).toContain(what);
    expect(b.fix).toContain(fix);
  });
  it("one that works, is being tried or was never tried is not blocked", () => {
    for (const s of ["connected", "testing", "not tested"] as const) expect(blockerOfCli(cli(s))).toBeNull();
  });
});

describe("the whole list", () => {
  const codes = (over: Partial<BlockerFacts>) => blockersOf(facts(over)).map((b) => b.code);
  it("starts with what stops everything", () => {
    expect(codes({ hasBrain: false, powershell: "blocked by policy", connections: [cli("not signed in")] })).toEqual(["NO_ROUTER_KEY", "POWERSHELL", "SIGN_IN"]);
    expect(codes({ agents: [] })).toEqual(["NOTHING_FOUND"]);
    expect(codes({ agents: [], scanning: true })).toEqual([]);
    expect(codes({ desktopConsent: false, windows: [win("NO_INPUT", "x", { allowed: false })] })).toEqual(["WINDOWS_OFF"]);
  });
  it("names what is switched off once, and not as broken", () => {
    const list = blockersOf(facts({ mayUseCli: () => false, connections: [cli("not signed in")], windows: [win("NO_INPUT", "x", { allowed: false })] }));
    expect(list.map((b) => b.code)).toEqual(["SWITCHED_OFF"]);
    expect(list[0]!.what).toContain("Codex (command line), Copilot (desktop app)");
  });
  it("a window that is not needed, because its command line works, is not listed", () => {
    const window = win("NO_INPUT", "x", { id: "chatgpt", name: "ChatGPT" });
    expect(codes({ connections: [cli("connected")], windows: [window] })).toEqual([]);
    expect(codes({ connections: [cli("not signed in")], windows: [window] })).toEqual(["SIGN_IN", "NO_INPUT"]);
  });
  it("a program that was found but does not run is listed", () => {
    expect(codes({ agents: [{ id: "codex", name: "Codex", path: "C:\\x\\codex.cmd", ready: false, problem: "node is missing" }] })).toEqual(["NO_ANSWER"]);
    expect(codes({ agents: [{ id: "codex", name: "Codex", path: "C:\\x\\codex.cmd", ready: false, problem: "It gave no answer within 30 seconds" }] })).toEqual(["TIMEOUT"]);
  });
  it("a command line without a prompt mode is listed only when its window can't do the work either", () => {
    const agents = [{ id: "freebuff", name: "Freebuff", path: "C:\\x\\freebuff.cmd", ready: false, problem: "This version's help doesn't list --print" }];
    const window = win(undefined, "", { id: "freebuff", name: "Freebuff", lastConnect: null });
    expect(codes({ agents })).toEqual(["NO_PROMPT_MODE"]);
    expect(codes({ agents, windows: [window] })).toEqual([]);
    expect(codes({ agents, windows: [{ ...window, lastConnect: win("SIGN_IN", "x").lastConnect }] })).toEqual(["NO_PROMPT_MODE", "SIGN_IN"]);
  });
  it("the report holds the fix and the exact words, without the user's folder", () => {
    const text = reportOf(blockersOf(facts({ windows: [win("ERROR", "cannot open " + os.homedir() + "\\x.json")] })), "9.9.9");
    expect(text).toContain("Harness-Studio 9.9.9");
    expect(text).toMatch(/Blocking: .*\n {3}Fix: .*\n {3}It said: cannot open ~/);
    expect(text).not.toContain(os.homedir());
  });
});

describe("a program that is late on a busy computer", () => {
  it("is asked once more, with more time, and one after another", async () => {
    let running = 0;
    let most = 0;
    const asked: number[] = [];
    const slow = async (ms: number) => {
      asked.push(ms);
      if (ms === 15_000) return { text: "", late: true };
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return { text: "Usage: x", late: false };
    };
    expect(await Promise.all([askForHelp("a", slow), askForHelp("b", slow), askForHelp("c", slow)])).toEqual(["Usage: x", "Usage: x", "Usage: x"]);
    expect(most).toBe(1);
    expect(asked.filter((ms) => ms > 15_000)).toHaveLength(3);
  });
  it("one that is never in time is not waited for twice again, and one that answered is asked once", async () => {
    let n = 0;
    const never = async () => { n++; return { text: "", late: true }; };
    await askForHelp("never", never);
    expect(n).toBe(2);
    await askForHelp("never", never);
    expect(n).toBe(3);
    let m = 0;
    await askForHelp("silent", async () => { m++; return { text: "", late: false }; });
    expect(m).toBe(1);
  });
});

describe("the version in the report", () => {
  it("is the installed release, not the server's own number", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-"));
    const deep = path.join(root, "dist", "server", "router");
    fs.mkdirSync(deep, { recursive: true });
    expect(releaseVersion("0.0.1", deep)).toBe("0.0.1");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "harness-studio", version: "7.8.9" }));
    expect(releaseVersion("0.0.1", deep)).toBe("7.8.9");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("Windows PowerShell", () => {
  it("is a problem only when it did not run", () => {
    expect(whyNoRows({ stdout: "[1]", stderr: "x", code: 1 })).toBeNull();
    expect(whyNoRows({ stdout: "", stderr: "", code: 1 })).toBeNull();
    expect(whyNoRows({ stdout: "", code: "ENOENT" })).toContain("ENOENT");
    expect(whyNoRows({ stdout: "", killed: true })).toContain("did not finish");
    expect(whyNoRows({ stdout: "", stderr: "This script is blocked by your administrator", code: 1 })).toContain("blocked by your administrator");
  });
});

describe("over the API", () => {
  it("gives the list with a report, and a fault in Connect is an answer about the app", async () => {
    const t = makeTestApp();
    apps.push(t);
    noteFault("POST /api/x: boom");
    const got = (await t.app.inject({ method: "GET", url: "/api/router/blockers" })).json<{ blockers: Array<{ code: string; fix: string }>; report: string }>();
    expect(got.blockers.map((b) => b.code)).toEqual(expect.arrayContaining(["NO_ROUTER_KEY", "FAULT"]));
    expect(got.blockers.every((b) => b.fix !== "")).toBe(true);
    expect(got.report).toContain("POST /api/x: boom");
    t.ctx.desktop.connect = () => Promise.reject(new Error("the profile file could not be written"));
    const res = await t.app.inject({ method: "POST", url: "/api/router/desktop/copilot/connect" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ result: { ok: boolean; reason: string } }>().result).toMatchObject({ ok: false, reason: "the profile file could not be written" });
  });
});
