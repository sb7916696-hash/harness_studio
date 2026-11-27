import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { hiddenArgs, NO_BROWSER } from "../src/quiet-processes.js";

describe("quiet processes", () => {
  it("adds windowsHide for every call shape and keeps a caller's own value", () => {
    const cb = () => undefined;
    expect(hiddenArgs(["x"], 2)).toEqual(["x", { windowsHide: true }]);
    expect(hiddenArgs(["x", ["a"]], 2)).toEqual(["x", ["a"], { windowsHide: true }]);
    expect(hiddenArgs(["x", ["a"], { cwd: "d" }], 2)).toEqual(["x", ["a"], { windowsHide: true, cwd: "d" }]);
    expect(hiddenArgs(["x", undefined, { cwd: "d" }], 2)).toEqual(["x", undefined, { windowsHide: true, cwd: "d" }]);
    expect(hiddenArgs(["x", ["a"], cb], 2)).toEqual(["x", ["a"], { windowsHide: true }, cb]);
    expect(hiddenArgs(["x", cb], 2)).toEqual(["x", { windowsHide: true }, cb]);
    expect(hiddenArgs(["cmd", cb], 1)).toEqual(["cmd", { windowsHide: true }, cb]);
    expect(hiddenArgs(["cmd", { windowsHide: false }], 1)).toEqual(["cmd", { windowsHide: false }]);
  });

  it("Python resolves the no-browser setting to a command that takes the address (never the default browser)", () => {
    let out: string;
    try {
      out = execFileSync("python", ["-I", "-c", "import webbrowser; b = webbrowser.get(); print(b.name); print(b.args)"], { env: { ...process.env, BROWSER: NO_BROWSER }, encoding: "utf8" });
    } catch {
      return; // no Python on this machine
    }
    if (process.platform !== "win32") return;
    const [name, args] = out.trim().split(/\r?\n/);
    expect(name).toBe("C:/Windows/System32/cmd.exe");
    expect(args).toContain("%s");
    expect(args).toContain("rem");
  });
});
