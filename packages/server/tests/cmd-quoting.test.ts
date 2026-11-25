/**
 * Security plan F9 (cmd.exe quoting for .cmd shims) and F8 (the connector runner's approval rule). No process is started.
 */
import { describe, expect, it } from "vitest";
import { cmdJoin, cmdQuote, isCmdSafeArg } from "../src/connectors/cmd-args.js";
import { launchSpec } from "../src/connectors/deps.js";
import { approvalFlagFor } from "../src/connectors/runner.js";

describe("F9: cmdQuote / launchSpec", () => {
  it("throws on every cmd metacharacter", () => {
    for (const bad of ["a|b", "a&b", "a^b", "a>b", "a<b", "a%PATH%", 'a"b', "a\nb", "a\rb", "a!b", "a\0b"]) {
      expect(isCmdSafeArg(bad), JSON.stringify(bad)).toBe(false);
      expect(() => cmdQuote(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("quotes only what needs it", () => {
    expect(cmdQuote("--model")).toBe("--model");
    expect(cmdQuote("C:\\x\\y.cmd")).toBe("C:\\x\\y.cmd");
    expect(cmdQuote("a b")).toBe('"a b"');
    expect(cmdQuote("a(b)")).toBe('"a(b)"');
    expect(cmdQuote("a,b;c")).toBe('"a,b;c"');
    expect(cmdQuote("")).toBe('""');
    expect(cmdQuote("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(cmdJoin("x.cmd", ["--model", "a b"])).toBe('x.cmd --model "a b"');
  });

  it("launchSpec on win32 quotes the second argument only and refuses unsafe ones for every argument", () => {
    const l = launchSpec("x.cmd", ["--model", "a b"], "win32");
    expect(l.args[3]).toBe('"x.cmd --model "a b""');
    expect(l.verbatim).toBe(true);
    expect(() => launchSpec("x.cmd", ["--model", "x|calc"], "win32")).toThrow();
    expect(() => launchSpec("x.bat", ["a&b"], "win32")).toThrow();
    expect(() => launchSpec("x.ps1", ["a\nb"], "win32")).toThrow();
    expect(launchSpec("x.exe", ["a|b"], "win32").args).toEqual(["a|b"]);
  });
});

describe("F8: the connector runner's approval flag rule", () => {
  const low = { flag: "--yes-always", risk: "low" as const };
  const medium = { flag: "--auto-approve", risk: "medium" as const };
  const high = { flag: "--full-auto", risk: "high" as const };

  it("low only inside the run sandbox; medium and high only with consent", () => {
    expect(approvalFlagFor([low], {})).toHaveProperty("why");
    expect(approvalFlagFor([low], { sandboxed: false })).toHaveProperty("why");
    expect(approvalFlagFor([low], { sandboxed: true })).toEqual({ args: ["--yes-always"] });
    expect(approvalFlagFor([medium], { sandboxed: true })).toHaveProperty("why");
    expect(approvalFlagFor([medium], { consentHighRiskApproval: true })).toEqual({ args: ["--auto-approve"] });
    expect(approvalFlagFor([high], { sandboxed: true })).toHaveProperty("why");
    expect(approvalFlagFor([high], { consentHighRiskApproval: true })).toEqual({ args: ["--full-auto"] });
    expect(approvalFlagFor([], { sandboxed: true })).toHaveProperty("why");
  });
});
