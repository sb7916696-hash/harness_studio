/**
 * Connection methods for any agent in the official ACP registry, from data, with fixed inputs (no
 * real machine lookups): the registry's entries are read for this platform, and an installed agent
 * gets the registry's ACP command; one that isn't installed is never downloaded.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commandName, localAcpAgents, simplify } from "../src/router/acp-registry.js";
import { defFromHelp } from "../src/agents.js";

const snapshot = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "acp-registry.json"), "utf8")) as { agents: Array<{ id: string }> };

describe("the ACP registry as connection data", () => {
  it("ships a snapshot of the official registry", () => {
    expect(snapshot.agents.length).toBeGreaterThanOrEqual(40);
    expect(snapshot.agents.map((a) => a.id)).toEqual(expect.arrayContaining(["gemini", "opencode", "goose", "github-copilot-cli", "claude-acp", "codex-acp", "qwen-code", "kiro", "cursor"]));
  });

  it("reads registry entries for this platform", () => {
    const raw = { agents: [
      { id: "goose", name: "goose", distribution: { binary: { "windows-x86_64": { cmd: "./goose-package\\goose.exe", args: ["acp"] }, "linux-x86_64": { cmd: "./goose", args: ["acp"] } } } },
      { id: "gemini", name: "Gemini CLI", distribution: { npx: { package: "@google/gemini-cli@0.67.0", args: ["--acp"] } } },
    ] };
    const win = simplify(raw, "win32");
    expect(win[0]!.binary).toEqual({ cmd: "./goose-package\\goose.exe", args: ["acp"] });
    expect(win[1]!.npx).toEqual({ package: "@google/gemini-cli", args: ["--acp"] });
    expect(commandName("./goose-package\\goose.exe")).toBe("goose");
    expect(commandName("./dist-package\\cursor-agent.cmd")).toBe("cursor-agent");
  });

  it("uses only agents installed here, with the registry's ACP command", async () => {
    const which = async (name: string) => (name === "goose" ? "C:/bin/goose.exe" : null);
    const local = await localAcpAgents(which, [
      { id: "goose", name: "goose", binary: { cmd: "./goose.exe", args: ["acp"] } },
      { id: "kiro", name: "Kiro CLI", binary: { cmd: "./kirocli/bin/kiro-cli", args: ["acp", "--agent-engine=v3"] } },
    ]);
    expect(local).toEqual([{ registryId: "goose", name: "goose", command: "goose", file: "C:/bin/goose.exe", args: ["acp"], via: "binary" }]);
  });
});

describe("unknown CLIs read from their own --help", () => {
  it("finds every ACP and one-shot form the research found", () => {
    expect(defFromHelp("goose", "Commands:\n  acp      Run as ACP server\n  run      Run one task")?.acp?.args).toEqual(["acp"]);
    expect(defFromHelp("droid", "  exec   --output-format text|json|acp-daemon")?.acp?.args).toEqual(["exec", "--output-format", "acp-daemon"]);
    expect(defFromHelp("grok", "Commands:\n  agent stdio   ACP over stdio")?.acp?.args).toEqual(["agent", "stdio"]);
    expect(defFromHelp("aider", "  --message MSG   one message then exit")?.args("hi", "read", "")).toEqual(["--message", "hi"]);
    expect(defFromHelp("amp", "  -x, --execute   run once")?.args("hi", "read", "")).toEqual(["--execute", "hi"]);
    expect(defFromHelp("kiro-cli", "Commands:\n  chat   start a chat\n  --no-interactive")?.args("hi", "read", "")).toEqual(["chat", "--no-interactive", "hi"]);
    expect(defFromHelp("nothing", "usage: nothing [files]")).toBeNull();
  });
});
