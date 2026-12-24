/**
 * Security plan F10: a CLI agent gets an allowlisted environment (its vendor's own variables), and unknown PATH programs are not run with --help.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentEnv, discoverFromPath } from "../src/agents.js";

const KEYS = { ANTHROPIC_API_KEY: "a-key", OPENAI_API_KEY: "o-key", GITHUB_TOKEN: "g-token", AWS_SECRET_ACCESS_KEY: "aws", HARNESS_AUTH: "h", npm_config_x: "n" };
const saved: Record<string, string | undefined> = {};
for (const k of [...Object.keys(KEYS), "CLAUDECODE"]) saved[k] = process.env[k];
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("F10: agentEnv allowlist", () => {
  it("codex gets OPENAI_* but not ANTHROPIC_*, GITHUB_TOKEN, cloud keys or harness settings", () => {
    Object.assign(process.env, KEYS);
    const env = agentEnv("codex");
    expect(env.OPENAI_API_KEY).toBe("o-key");
    for (const k of ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "HARNESS_AUTH", "npm_config_x"]) expect(env[k], k).toBeUndefined();
    expect(env.PATH ?? env.Path).toBeDefined();
  });

  it("claude-code gets ANTHROPIC_* only; an auto-found agent and a plain call get neither", () => {
    Object.assign(process.env, KEYS);
    delete process.env.CLAUDECODE; // set when these tests are run from inside that app (app-truth.test.ts covers that case)
    expect(agentEnv("claude-code").ANTHROPIC_API_KEY).toBe("a-key");
    expect(agentEnv("claude-code").OPENAI_API_KEY).toBeUndefined();
    for (const e of [agentEnv("auto-foo"), agentEnv("cat-bar"), agentEnv()]) {
      expect(e.ANTHROPIC_API_KEY).toBeUndefined();
      expect(e.OPENAI_API_KEY).toBeUndefined();
    }
  });
});

describe("F10: discovery does not run unlisted programs", () => {
  it("a look-alike in a folder that is not an install folder is listed, not executed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f10-path-"));
    fs.writeFileSync(path.join(dir, process.platform === "win32" ? "agent.cmd" : "agent"), "x");
    const calls: string[] = [];
    const help = async (f: string) => {
      calls.push(f);
      return "  -p, --print <prompt>  run once";
    };
    const blocked = await discoverFromPath(dir, { trustedDirs: [], allowAnyDir: false, help, known: new Set() });
    expect(calls).toEqual([]);
    expect(blocked.skipped).toEqual(["agent"]);
    expect(blocked.defs).toEqual([]);
    const allowed = await discoverFromPath(dir, { trustedDirs: [path.resolve(dir).toLowerCase()], allowAnyDir: false, help, known: new Set() });
    expect(calls.length).toBe(1);
    expect(allowed.defs[0]?.id).toBe("auto-agent");
  });
});
