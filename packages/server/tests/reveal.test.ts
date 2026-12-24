/**
 * "Reveal in file manager": the window must actually appear, so the launch is not hidden on
 * Windows (a hidden start makes Explorer open its folder window invisible). A fake spawn
 * records the arguments instead of opening anything.
 */
import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import { revealInFileManager } from "../src/reveal.js";

interface Call {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

function recorder(): { spawn: unknown; calls: Call[] } {
  const calls: Call[] = [];
  const spawn = (command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return { unref: () => undefined };
  };
  return { spawn: spawn as never, calls };
}

describe("revealInFileManager", () => {
  const folder = os.tmpdir();
  const file = path.join(folder, "a.txt");

  it("opens the folder itself, visibly", () => {
    const { spawn, calls } = recorder();
    revealInFileManager(folder, { spawn: spawn as never });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    if (process.platform === "win32") {
      expect(call.command).toBe("explorer.exe");
      expect(call.args).toEqual([folder]);
      // The bug this guards: windowsHide: true makes Explorer's window invisible.
      expect(call.options.windowsHide).not.toBe(true);
    } else {
      expect(call.command === "open" || call.command === "xdg-open").toBe(true);
    }
    expect(call.options.detached).toBe(true);
  });

  it("selects the file in its folder (win32) instead of opening the file itself", () => {
    const { spawn, calls } = recorder();
    revealInFileManager(file, { spawn: spawn as never });
    expect(calls).toHaveLength(1);
    if (process.platform === "win32") expect(calls[0]!.args).toEqual(["/select," + file]);
    // A path that is not there is treated as a file target too, never a crash.
    revealInFileManager(path.join(folder, "not-there.txt"), { spawn: spawn as never });
    expect(calls).toHaveLength(2);
  });
});
