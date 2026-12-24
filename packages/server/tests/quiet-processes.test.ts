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

  it("Python resolves the no-browser setting to a command that takes the address and succeeds without falling back", () => {
    const script = [
      "import webbrowser",
      "webbrowser.WindowsDefault.open = lambda *a, **kw: (_ for _ in ()).throw(AssertionError('fell back to WindowsDefault'))",
      "b = webbrowser.get()",
      "print(b.name)",
      "print(b.args)",
      "assert webbrowser.open('https://openrouter.ai/models?a=1&b=2') is True",
    ].join("\n");
    let out: string;
    try {
      out = execFileSync("python", ["-I", "-c", script], { env: { ...process.env, BROWSER: NO_BROWSER }, encoding: "utf8" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // no Python on this machine
      throw e;
    }
    if (process.platform !== "win32") return;
    const [name, args] = out.trim().split(/\r?\n/);
    expect(name).toBe(process.execPath.replace(/\\/g, "/"));
    expect(args).toContain("%s");
  });
});
