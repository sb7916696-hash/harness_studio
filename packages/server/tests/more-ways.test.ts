/**
 * The connection ways found by reading the listed agents' repos, each with a stand-in agent (no real
 * CLI): an agent that exposes itself as an MCP server, an interactive-only agent driven through a
 * hidden terminal, and the catalog of 123 agents with their documented forms.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { closeAllMcpAgents, mcpAgentStream, pickPromptTool } from "../src/router/mcp-agent.js";
import { ptyAgentStream, ptyTiming, SETUP_SCREEN, stripTerminal, URL_OFFER, waitsForInput } from "../src/router/pty-agent.js";
import { loadCatalog, looksLike } from "../src/router/cli-catalog.js";

const here = path.dirname(fileURLToPath(import.meta.url));
afterAll(() => closeAllMcpAgents());

const req: HarnessModelRequest = {
  model: "m",
  system: "You are Harness-Studio.",
  tools: [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } as never }],
  messages: [{ id: "u", role: "user", blocks: [{ kind: "text", text: "Create probe.txt containing ok." }] }],
};

async function collect(s: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of s) out.push(e);
  return out;
}

describe("an agent that exposes itself as an MCP server", () => {
  it("picks the prompt tool from the schemas and asks for read-only where offered", () => {
    const pick = pickPromptTool([
      { name: "mcp__a__list_sessions", inputSchema: { type: "object", properties: {} } },
      { name: "mcp__a__codex", inputSchema: { type: "object", properties: { prompt: { type: "string" }, sandbox: { type: "string", enum: ["read-only", "workspace-write"] }, "approval-policy": { type: "string", enum: ["on-request", "never"] } }, required: ["prompt"] } },
    ]);
    expect(pick).toEqual({ tool: "mcp__a__codex", promptField: "prompt", fixed: { sandbox: "read-only", "approval-policy": "never" } });
    // A tool with a required field Harness-Studio can't fill is not used.
    expect(pickPromptTool([{ name: "x", inputSchema: { type: "object", properties: { prompt: { type: "string" }, repo: { type: "string" } }, required: ["prompt", "repo"] } }])).toBeNull();
  });

  it("calls the real MCP tool and gets Harness-Studio commands back", async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-log-")), "log.jsonl");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cwd-"));
    const events = await collect(mcpAgentStream("fake", { file: process.execPath, args: [path.join(here, "fixtures", "fake-mcp-agent.mjs")] }, { ...process.env, FAKE_MCP_LOG: log }, req, cwd, new AbortController().signal));
    const call = events.find((e) => e.type === "tool-call") as { name: string; argsDelta: string } | undefined;
    expect(call?.name).toBe("Write");
    expect(JSON.parse(call!.argsDelta)).toEqual({ file_path: "probe.txt", content: "ok" });
    const sent = JSON.parse(fs.readFileSync(log, "utf8").trim()) as Record<string, string>;
    expect(sent.sandbox).toBe("read-only");
    expect(sent["approval-policy"]).toBe("never");
    expect(sent.prompt).toContain("You are Harness-Studio.");
    expect(events.find((e) => e.type === "answered-by")).toMatchObject({ appId: "fake", transport: "MCP-SERVER" });
  }, 60_000);
});

describe("an interactive-only agent through a hidden terminal", () => {
  it("strips the terminal's colour and cursor codes", () => {
    expect(stripTerminal("\x1b[1;32mFake\x1b[0m ready\r\n\x1b]0;title\x07> ")).toBe("Fake ready\n> ");
  });

  it("never answers an agent's own setup or sign-in screen", () => {
    expect(SETUP_SCREEN.test("Welcome to Cline! Choose a provider to get started")).toBe(true);
    expect(SETUP_SCREEN.test("Please sign in with your browser")).toBe(true);
    expect(SETUP_SCREEN.test("Do you trust the files in this folder?")).toBe(true);
    expect(SETUP_SCREEN.test("Fake ready > ")).toBe(false);
  });

  it("recognises a screen that waits for a message, and nothing else", () => {
    expect(waitsForInput("Fake ready\n> ")).toBe(true);
    expect(waitsForInput("Welcome\n│ ❯ │")).toBe(true);
    expect(waitsForInput("Cline\nType your message below")).toBe(true);
    expect(waitsForInput("Loading…")).toBe(false);
    expect(waitsForInput("How would you like to proceed?\n  1) Use an OpenRouter key\n  2) Skip")).toBe(false);
  });

  it("never answers a screen that offers a web page", () => {
    expect(URL_OFFER.test("Open https://openrouter.ai/models in your browser to get a key")).toBe(true);
    expect(URL_OFFER.test("Please visit https://example.com/login to sign in")).toBe(true);
    expect(URL_OFFER.test("Fake ready > ")).toBe(false);
    expect(URL_OFFER.test("Docs: https://example.com/docs")).toBe(false);
  });

  it("sends nothing at all to a first-run menu that shows no input prompt", async () => {
    Object.assign(ptyTiming, { readyQuietMs: 200, readyMaxMs: 2_000, answerQuietMs: 300, answerMaxMs: 3_000 });
    const sent: string[] = [];
    const load = async () => ({
      spawn() {
        return {
          onData: (cb: (d: string) => void) => { setTimeout(() => cb("Pick how to continue:\n  1) Use an OpenRouter key\n  2) Skip for now\n"), 20); },
          onExit: () => undefined,
          write: (d: string) => { sent.push(d); },
          kill: () => undefined,
        };
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "menu-cwd-"));
    const events = await collect(ptyAgentStream("menu-agent", { file: "menu-agent", args: [] }, { ...process.env }, req, cwd, new AbortController().signal, load as never));
    expect(sent).toEqual([]);
    expect(events.find((e) => e.type === "error")).toMatchObject({ error: { kind: "auth" } });
  }, 30_000);

  it("stops before another Enter when a sign-in page is offered after the first key", async () => {
    Object.assign(ptyTiming, { readyQuietMs: 200, readyMaxMs: 2_000, answerQuietMs: 300, answerMaxMs: 3_000 });
    const sent: string[] = [];
    const load = async () => ({
      spawn() {
        let data: (d: string) => void = () => undefined;
        return {
          onData: (cb: (d: string) => void) => { data = cb; setTimeout(() => cb("Agent ready\n> "), 20); },
          onExit: () => undefined,
          write: (d: string) => {
            sent.push(d);
            if (d === "\r") data("Please sign in: open https://openrouter.ai/models in your browser\n");
          },
          kill: () => undefined,
        };
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "signin-cwd-"));
    const events = await collect(ptyAgentStream("signin-agent", { file: "signin-agent", args: [] }, { ...process.env }, req, cwd, new AbortController().signal, load as never));
    expect(sent.filter((d) => d === "\r")).toHaveLength(1); // the first Enter only; never a second one onto the sign-in screen
    expect(events.find((e) => e.type === "error")).toMatchObject({ error: { kind: "auth" } });
  }, 30_000);

  it("pastes the prompt and reads the command off the screen", async () => {
    Object.assign(ptyTiming, { readyQuietMs: 800, readyMaxMs: 8_000, answerQuietMs: 1_500, answerMaxMs: 20_000 });
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tui-log-")), "log.txt");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tui-cwd-"));
    const events = await collect(ptyAgentStream("fake-tui", { file: process.execPath, args: [path.join(here, "fixtures", "fake-tui-agent.mjs")] }, { ...process.env, FAKE_TUI_LOG: log }, req, cwd, new AbortController().signal));
    const call = events.find((e) => e.type === "tool-call") as { name: string; argsDelta: string } | undefined;
    expect(call?.name).toBe("Write");
    expect(fs.readFileSync(log, "utf8")).toContain("You are the brain inside Harness-Studio");
    expect(events.find((e) => e.type === "answered-by")).toMatchObject({ transport: "PTY" });
  }, 60_000);
});

describe("the catalog of CLI agents", () => {
  it("holds the agents from the directories, each with its repo and documented forms", () => {
    const cat = loadCatalog();
    expect(cat.length).toBeGreaterThanOrEqual(100);
    expect(cat.every((a) => a.repo.startsWith("https://github.com/"))).toBe(true);
    const qwen = cat.find((a) => a.name === "Qwen Code");
    expect(qwen?.oneshot).toEqual(["-p", "{prompt}"]);
    expect(cat.filter((a) => a.acp !== undefined).length).toBeGreaterThanOrEqual(15);
  });

  it("doesn't take a different program with the same name for the agent", () => {
    const forge = { id: "forgecode", name: "ForgeCode", repo: "https://github.com/tailcallhq/forgecode", stars: null, binary: "forge", install: null };
    expect(looksLike(forge, "ForgeCode - AI coding agent. Usage: forge -p <prompt> --model")).toBe(true);
    expect(looksLike(forge, "Forge - build tool for Minecraft mods. Usage: forge build")).toBe(false);
  });
});
