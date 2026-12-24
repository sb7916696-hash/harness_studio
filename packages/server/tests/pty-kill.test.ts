import { describe, expect, it } from "vitest";
import { quietPtyKill } from "../src/pty-kill.js";

describe("quietPtyKill", () => {
  it("calls the terminal's own kill once", () => {
    let kills = 0;
    quietPtyKill({ kill: () => { kills++; } });
    expect(kills).toBe(1);
  });

  it("does nothing for a process that already ended", () => {
    let kills = 0;
    quietPtyKill({ kill: () => { kills++; } }, { isGone: true });
    expect(kills).toBe(0);
  });

  it("swallows errors from a terminal that is already gone", () => {
    expect(() => quietPtyKill({ kill: () => { throw new Error("gone"); } })).not.toThrow();
  });

  it.skipIf(process.platform !== "win32")("switches off node-pty's console-list helper on Windows (it forks Node and fails AttachConsole when the server has no console)", async () => {
    let listed = 0;
    let kills = 0;
    const agent = { _getConsoleProcessList: async () => { listed++; return [1, 2, 3]; } };
    const pty = { pid: undefined as number | undefined, _agent: agent, kill: () => { kills++; void agent._getConsoleProcessList(); } };
    quietPtyKill(pty);
    expect(kills).toBe(1);
    expect(listed).toBe(0);
    expect(await agent._getConsoleProcessList()).toEqual([]);
  });
});
