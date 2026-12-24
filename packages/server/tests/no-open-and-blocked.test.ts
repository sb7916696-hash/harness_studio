/** No Node program may open the user's browser; blocked models (owner: no Claude) are never offered or prompted. */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { blockedModels, isBlocked } from "../src/router/blocked-models.js";
import { CLI_AGENTS } from "../src/agents.js";
import { createRunSandbox } from "../src/router/run-sandbox.js";
import { SwitchedConsent } from "../src/context.js";

const guard = fileURLToPath(new URL("../src/no-open.cjs", import.meta.url));
const { opensWeb, lineOpensWeb } = createRequire(import.meta.url)(guard) as { opensWeb(f: string, a: string[]): boolean; lineOpensWeb(c: string): boolean };
const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");

describe("no browser from Node programs", () => {
  it("recognises the ways a web address is opened, and nothing else", () => {
    expect(opensWeb("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", ["-NoProfile", "-EncodedCommand", encoded('Start "https://openrouter.ai/models"')])).toBe(true);
    expect(opensWeb("cmd.exe", ["/c", "start", '""', "https://example.com"])).toBe(true);
    expect(opensWeb("rundll32.exe", ["url.dll,FileProtocolHandler", "https://example.com"])).toBe(true);
    expect(opensWeb("C:/Program Files/Google/Chrome/Application/chrome.exe", ["https://example.com"])).toBe(true);
    expect(opensWeb("powershell.exe", ["-EncodedCommand", encoded("Get-Process")])).toBe(false);
    expect(opensWeb("git", ["clone", "https://example.com/repo.git"])).toBe(false);
    expect(opensWeb("curl.exe", ["https://example.com"])).toBe(false);
    expect(lineOpensWeb('start "" "https://example.com"')).toBe(true);
    expect(lineOpensWeb("npm install https://example.com/pkg.tgz")).toBe(false);
  });

  it("replaces the call in a real preloaded process (nothing opens)", () => {
    const script = "const cp=require('node:child_process');const c=cp.spawn('powershell.exe',['-NoProfile','-EncodedCommand','" + encoded('Start "https://openrouter.ai/models"') + "']);console.log(c.spawnargs.join(' '))";
    const out = execFileSync(process.execPath, ["--require", guard, "-e", script], { encoding: "utf8" });
    expect(out).not.toContain("powershell");
    expect(out).toContain("-e");
  });
});

describe("blocked models", () => {
  const blocked = blockedModels({});
  it("blocks Claude wherever it is offered, by whole words", () => {
    for (const name of ["claude-code", "antigravity-cli/claude-opus-4-6-thinking", "anthropic/claude-sonnet-5", "opencode/claude-haiku-4-5", "Claude Opus 4.6 (Thinking)"]) expect(isBlocked(blocked, name)).toBe(true);
    for (const name of ["antigravity-cli/gemini-4-hydrogen", "opencode/beam-free", "octopus-7b", "copilot-cli/default"]) expect(isBlocked(blocked, name)).toBe(false);
  });

  it("can be changed or emptied by the owner", () => {
    expect(blockedModels({ HARNESS_BLOCKED_MODELS: "" })).toBeNull();
    expect(isBlocked(blockedModels({ HARNESS_BLOCKED_MODELS: "gemini" }), "x/gemini-4")).toBe(true);
  });

  it("uses the user's own list instead of the built-in one, unless the environment sets it", () => {
    expect(isBlocked(blockedModels({}, ["gemini"]), "claude-code")).toBe(false);
    expect(isBlocked(blockedModels({}, ["gemini"]), "x/gemini-4")).toBe(true);
    expect(blockedModels({}, [])).toBeNull();
    expect(isBlocked(blockedModels({ HARNESS_BLOCKED_MODELS: "beam" }, ["gemini"]), "x/gemini-4")).toBe(false);
  });

  it("sends a blocked app no test prompt", () => {
    const consent = new SwitchedConsent(null, () => true, blocked);
    expect(consent.mayPrompt("claude-code")).toBe(false);
    expect(consent.mayPrompt("opencode")).toBe(true);
  });

  it("keeps aider non-interactive with --no-git, --no-browser, and sandbox env flags", () => {
    const aider = CLI_AGENTS.find((a) => a.id === "aider");
    expect(aider).toBeDefined();
    const args = aider!.args("hi", "read", "--message --yes-always --no-git --no-browser --no-gitignore --no-fancy-input --no-pretty");
    expect(args).toContain("--no-git");
    expect(args).toContain("--no-browser");
    const sb = createRunSandbox({ taskId: "t-aider-guard", agentId: "aider" });
    try {
      const env = sb.env();
      expect(env.AIDER_GIT).toBe("false");
      expect(env.AIDER_GITIGNORE).toBe("false");
      expect(env.AIDER_BROWSER).toBe("false");
      expect(env.AIDER_GUI).toBe("false");
    } finally {
      sb.dispose();
    }
  });
});
