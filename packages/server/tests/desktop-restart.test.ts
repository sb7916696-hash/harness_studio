/** Closing an app's running copies so it can be started with its developer port. Stand-in processes: nothing real is touched. */
import { describe, expect, it } from "vitest";
import { closeRunningCopies, type ProcInfo } from "../src/router/desktop/cdp-launch.js";

const exe = "C:\\apps\\chat\\Chat.exe";
const proc = (pid: number, path = exe, cmd = path): ProcInfo => ({ pid, ppid: 1, name: "Chat.exe", cmd, path });

describe("closing the running copies of an app", () => {
  it("asks first, ends only what stays, and leaves other programs alone", async () => {
    let live = [proc(10), proc(11), proc(12, exe, exe + " --type=renderer"), proc(13, "C:\\apps\\other\\Chat.exe")];
    const asked: number[] = [];
    const killed: number[] = [];
    const done = await closeRunningCopies(exe, { processes: async () => live, ask: (pid) => { asked.push(pid); if (pid === 10) live = live.filter((p) => p.pid !== 10); }, kill: (pid) => { killed.push(pid); live = live.filter((p) => p.pid !== pid); }, waitMs: 5 });
    expect(done).toBe(true);
    expect(asked).toEqual([10, 11]);
    expect(killed).toEqual([11]);
    expect(live.map((p) => p.pid)).toEqual([12, 13]);
  });

  it("says so when a copy cannot be ended", async () => {
    expect(await closeRunningCopies(exe, { processes: async () => [proc(10)], ask: () => undefined, kill: () => { throw new Error("denied"); }, waitMs: 5 })).toBe(false);
  });
});
