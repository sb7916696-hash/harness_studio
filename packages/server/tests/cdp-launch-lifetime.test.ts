/**
 * F12 (security plan): the DevTools port of a relaunched app. Mock only: the spawn, the probe, the process list and the kill are all
 * stand-ins, so no program is started, contacted or ended.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { freePort, isRecordedInstance, launchDebuggable, launchedDebuggables, reapStaleDebuggables, setLaunchRegistry, shutdownLaunchedDebuggables, unsafeDebugArgument, type LaunchedRecord, type LaunchOptions, type ProcInfo } from "../src/router/desktop/cdp-launch.js";
import { CdpDriver } from "../src/router/desktop/cdp-driver.js";
import { freshDir } from "./helpers.js";

class FakeChild extends EventEmitter {
  constructor(readonly pid: number) { super(); }
  unref(): void {}
}

let nextPid = 40_000;

function launch(extra: Partial<LaunchOptions> = {}) {
  const child = new FakeChild(nextPid++);
  const spawned: Array<{ file: string; args: string[] }> = [];
  let probes = 0;
  const result = launchDebuggable({
    exePath: process.execPath,
    spawnProcess: (file, args) => { spawned.push({ file, args }); return child; },
    // Nothing answers before the start; the endpoint answers afterwards.
    probe: async () => probes++ > 0,
    ...extra,
  });
  return { child, spawned, result };
}

const recorded = (file: string) => (JSON.parse(fs.readFileSync(file, "utf8")) as LaunchedRecord[]).map((r) => r.pid);

afterEach(() => {
  shutdownLaunchedDebuggables({ kill: () => undefined });
  setLaunchRegistry(null);
});

describe("a program that takes no developer port", () => {
  it("is given up on soon when it ended and came back by itself with only a window", async () => {
    const l = launch({ probe: async () => false, hasWindow: async () => true, windowGraceMs: 50, waitMs: 20_000 });
    setTimeout(() => l.child.emit("exit", 0), 10);
    const from = Date.now();
    const r = await l.result;
    expect(r).toMatchObject({ ok: false, status: "NOT_DEBUGGABLE" });
    expect(r.reason).toContain("ended without opening a DevTools port");
    expect(Date.now() - from).toBeLessThan(5_000);
  });
});

describe("F12: arguments of a relaunched app", () => {
  it("binds only for its own loopback origin, on a port in the random range", async () => {
    const l = launch();
    const r = await l.result;
    expect(r.ok, r.reason).toBe(true);
    expect(r.port).toBeGreaterThanOrEqual(20_000);
    expect(r.port).toBeLessThan(60_000);
    expect(l.spawned[0]!.args).toEqual(["--remote-debugging-port=" + r.port, "--remote-allow-origins=http://127.0.0.1:" + r.port]);
    expect(l.spawned[0]!.args.join(" ")).not.toMatch(/0\.0\.0\.0|\*/);
  });

  it.each([
    [{ args: ["--remote-debugging-address=0.0.0.0"] }],
    [{ args: ["--remote-allow-origins=*"] }],
    [{ args: ["--remote-allow-origins", "x"], env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9 --remote-allow-origins=*" } }],
  ])("starts nothing for %j", async (extra) => {
    const l = launch(extra);
    expect(await l.result).toMatchObject({ ok: false, status: "FAILED" });
    expect(l.spawned).toEqual([]);
    expect(unsafeDebugArgument(["--remote-allow-origins=http://127.0.0.1:5"])).toBeNull();
  });

  it("never attaches to a port something else already answers on", async () => {
    const l = launch({ port: 25_555, probe: async () => true });
    expect(await l.result).toMatchObject({ ok: false, status: "FAILED" });
    expect(l.spawned).toEqual([]);
  });

  it("draws another port when one is taken", async () => {
    const picks = [21_000, 22_000];
    expect(await freePort(() => picks.shift()!, async (p) => p !== 21_000)).toBe(22_000);
    await expect(freePort(() => 21_000, async () => false)).rejects.toThrow(/no free port/);
  });
});

describe("F12: a relaunched app does not outlive the harness", () => {
  it("records what it started and ends exactly that at shutdown", async () => {
    const file = path.join(freshDir(), "cdp-launched.json");
    setLaunchRegistry(file);
    const a = launch();
    const b = launch();
    await Promise.all([a.result, b.result]);
    expect(recorded(file).sort()).toEqual([a.child.pid, b.child.pid].sort());
    // One of them exits by itself: it is forgotten, so its pid is never killed later.
    b.child.emit("exit", 0);
    expect(recorded(file)).toEqual([a.child.pid]);
    const killed: number[] = [];
    shutdownLaunchedDebuggables({ kill: (p) => killed.push(p) });
    expect(killed).toEqual([a.child.pid]);
    expect(recorded(file)).toEqual([]);
    expect(launchedDebuggables()).toEqual([]);
  });

  it("tells the caller when the program exits, so its port is forgotten", async () => {
    const gone: number[] = [];
    const l = launch({ onExit: (p) => gone.push(p) });
    const r = await l.result;
    l.child.emit("exit", 0);
    expect(gone).toEqual([r.port]);
    const cdp = new CdpDriver({ endpoints: async () => [] });
    cdp.remember("app.exe", { port: r.port!, pid: 1, exe: "app.exe" });
    cdp.forget("app.exe", r.port!);
    expect(await cdp.attachable({ exe: "app.exe" })).toBe(false);
  });

  it("at the next start ends only left-over instances whose program, start time and port still match", async () => {
    const file = path.join(freshDir(), "cdp-launched.json");
    const exe = process.execPath;
    const rec = (pid: number, over: Partial<LaunchedRecord> = {}): LaunchedRecord => ({ pid, exePath: exe, port: 30_000 + pid, flag: true, startedAt: 1_000_000, owner: 111, ...over });
    const proc = (pid: number, over: Partial<ProcInfo> = {}): ProcInfo => ({ pid, ppid: 1, name: path.basename(exe), path: exe, cmd: '"' + exe + '" --remote-debugging-port=' + (30_000 + pid), startedAt: 1_000_500, ...over });
    fs.writeFileSync(file, JSON.stringify([rec(10), rec(11), rec(12), rec(13), rec(14, { owner: 222 }), rec(15, { flag: false })]));
    setLaunchRegistry(file);
    const killed: number[] = [];
    await reapStaleDebuggables({
      kill: (p) => killed.push(p),
      alive: (owner) => owner === 222,
      processes: async () => [
        proc(10),
        // The pid now belongs to another program, to a later start, or to the user's own copy (no flag).
        proc(11, { path: path.join(path.dirname(exe), "other.exe") }),
        proc(12, { startedAt: 9_000_000 }),
        proc(13, { cmd: exe }),
        proc(14),
        proc(15, { cmd: exe }),
      ],
    });
    expect(killed).toEqual([10, 15]);
    // Another running server's instance stays on record.
    expect(recorded(file)).toEqual([14]);
    expect(isRecordedInstance(rec(15, { flag: false }), { pid: 15, ppid: 1, name: path.basename(exe), cmd: exe })).toBe(false);
  });

  it("keeps the records when the process list cannot be read", async () => {
    const file = path.join(freshDir(), "cdp-launched.json");
    fs.writeFileSync(file, JSON.stringify([{ pid: 10, exePath: "x.exe", port: 30_000, flag: true, startedAt: 1, owner: 111 }]));
    setLaunchRegistry(file);
    expect(await reapStaleDebuggables({ alive: () => false, processes: async () => [], kill: () => { throw new Error("no"); } })).toEqual([]);
    expect(recorded(file)).toEqual([10]);
  });
});
