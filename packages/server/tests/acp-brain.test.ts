/**
 * A CLI agent as Harness-Studio's brain over one live ACP session, with a stand-in agent (no real CLI):
 * its own command is refused, Harness-Studio gets the command instead, the session stays alive between
 * steps, and the second step sends only what is new.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { acpBrainStream, closeAllBrains, proposedCommands, useAcpCommand } from "../src/router/acp-brain.js";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");
const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "acp-log-")), "log.jsonl");
useAcpCommand(async () => ({ file: process.execPath, args: [fixture, log], shell: false }));
afterAll(() => closeAllBrains());

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

const tools = [{ name: "Bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } as never }];

describe("a CLI agent as Harness-Studio's brain over one live ACP session", () => {
  it("refuses the agent's own command, gets it as a Harness-Studio command, and keeps the session", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cwd-"));
    const req1: HarnessModelRequest = { model: "m", system: "You are Harness-Studio.", tools, messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text: "clear the folder" }] }] };
    const first = await collect(acpBrainStream("chat-1", "fake", null, req1, cwd, new AbortController().signal));
    // Who answered: the agent reports its model over ACP.
    expect(first.find((e) => e.type === "answered-by")).toMatchObject({ appId: "fake", modelId: "fake-model", transport: "CLI-ACP", modelSource: "reported" });
    // Its thinking streams, and its own command was refused, visibly.
    const thinking = first.filter((e) => e.type === "thinking-delta").map((e) => (e as { text: string }).text).join("");
    expect(thinking).toContain("Planning the change.");
    expect(thinking).toContain("Refused rm -rf old");
    // The same command comes to Harness-Studio to run with its own tools.
    const call = first.find((e) => e.type === "tool-call") as { name: string; argsDelta: string } | undefined;
    expect(call?.name).toBe("Bash");
    expect(JSON.parse(call!.argsDelta)).toEqual({ command: "rm -rf old" });

    // Step 2: Harness-Studio ran it and sends the result; only that goes to the agent, in the same process.
    const req2: HarnessModelRequest = {
      ...req1,
      messages: [
        ...req1.messages,
        { id: "a1", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t1", toolName: "Bash", input: { command: "rm -rf old" } }] },
        { id: "u2", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t1", content: [{ kind: "text", text: "removed old/" }] }] },
      ],
    };
    const second = await collect(acpBrainStream("chat-1", "fake", null, req2, cwd, new AbortController().signal));
    expect(second.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text).join("")).toBe("Done: the folder is cleared.");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt?: number; pid?: number; text?: string; permission?: string });
    const prompts = lines.filter((l) => l.prompt !== undefined);
    expect(lines.find((l) => l.permission !== undefined)?.permission).toBe("no");
    expect(prompts.map((p) => p.prompt)).toEqual([1, 2]);
    expect(new Set(prompts.map((p) => p.pid)).size).toBe(1);
    expect(prompts[0]!.text).toContain("You are Harness-Studio.");
    expect(prompts[1]!.text).not.toContain("You are Harness-Studio.");
    expect(prompts[1]!.text).toContain("RESULT (ok): removed old/");
  }, 60_000);

  it("refuses a change the agent makes with its own tool, and runs it as Harness-Studio's command instead", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-own-"));
    const write = [{ name: "Write", description: "Write a file", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } } } as never }];
    const ask = (text: string, offered = write): HarnessModelRequest => ({ model: "m", system: "", tools: offered, messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text }] }] });
    const events = await collect(acpBrainStream("chat-own", "fake", null, ask("OWN WRITE TOOL"), cwd, new AbortController().signal));
    const calls = events.filter((e) => e.type === "tool-call") as Array<{ name: string; argsDelta: string }>;
    expect(calls.map((c) => c.name)).toEqual(["Write"]);
    expect(JSON.parse(calls[0]!.argsDelta)).toEqual({ file_path: path.join(cwd, "notes.txt"), content: "hello\n" });
    // The agent itself was refused and nothing was written by it.
    expect(fs.existsSync(path.join(cwd, "notes.txt"))).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "finish", reason: "tool_use" });
    // Outside the workspace, or with no write tool offered (plan mode), nothing is taken over.
    for (const [key, req] of [["chat-out", ask("OWN WRITE TOOL OUTSIDE")], ["chat-plan", ask("OWN WRITE TOOL", [])]] as const) {
      const none = await collect(acpBrainStream(key, "fake", null, req, cwd, new AbortController().signal));
      expect(none.filter((e) => e.type === "tool-call")).toEqual([]);
    }
  }, 60_000);

  it("reads a proposed edit without guessing: a fragment becomes an Edit, an unclear one stays refused", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-prop-"));
    fs.writeFileSync(path.join(cwd, "a.txt"), "one two three");
    fs.writeFileSync(path.join(cwd, "b.txt"), "x x");
    const all = new Set(["Write", "Edit"]);
    const diff = (file: string, oldText: string, newText: string) => proposedCommands({ kind: "edit", content: [{ type: "diff", path: file, oldText, newText }] }, cwd, all);
    expect(diff("a.txt", "two", "2")).toMatchObject([{ name: "Edit", args: { old_string: "two", new_string: "2" } }]);
    expect(diff("a.txt", "one two three", "new")).toMatchObject([{ name: "Write", args: { content: "new" } }]);
    expect(diff("b.txt", "x", "y")).toEqual([]); // twice in the file
    expect(diff("a.txt", "", "overwrite?")).toEqual([]); // not empty on disk, and nothing says it replaces it
    expect(proposedCommands({ kind: "edit", rawInput: { filePath: "c.txt", content: "c" } }, cwd, all)).toMatchObject([{ name: "Write", file: path.join(cwd, "c.txt") }]);
    expect(proposedCommands({ kind: "edit", rawInput: { path: ".env", content: "k" } }, cwd, all)).toEqual([]);
    expect(proposedCommands({ kind: "execute", rawInput: { command: "rm -rf ." } }, cwd, all)).toEqual([]);
  });

  it("does not pass reasoning off as the answer; a command written inside it still counts", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-think-"));
    const ask = (text: string): HarnessModelRequest => ({ model: "m", system: "", tools, messages: [{ id: "u1", role: "user", blocks: [{ kind: "text", text }] }] });
    const empty = await collect(acpBrainStream("chat-think", "fake", null, ask("THOUGHTS ONLY"), cwd, new AbortController().signal));
    expect(empty.filter((e) => e.type === "text-delta")).toEqual([]);
    expect(empty.at(-1)).toMatchObject({ type: "error", error: { detail: "empty answer over ACP" } });
    const command = await collect(acpBrainStream("chat-think-2", "fake", null, ask("THOUGHTS ONLY WITH COMMAND"), cwd, new AbortController().signal));
    expect(command.filter((e) => e.type === "tool-call")).toHaveLength(1);
    expect(command.filter((e) => e.type === "text-delta")).toEqual([]);
  }, 60_000);

  it("recovers from an un-read Edit tool error with Read guidance in newPart", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cwd-"));
    const req: HarnessModelRequest = {
      model: "m",
      system: "You are Harness-Studio.",
      tools: [{ name: "Edit", description: "Edit a file", parameters: { type: "object", properties: { file_path: { type: "string" } } } as never }],
      messages: [
        { id: "u1", role: "user", blocks: [{ kind: "text", text: "fix stats" }] },
        { id: "a1", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t1", toolName: "Edit", input: { file_path: "src/stats.mjs", old_string: "a", new_string: "b" } }] },
        { id: "u2", role: "user", blocks: [{ kind: "tool_result", toolUseId: "t1", isError: true, content: [{ kind: "text", text: "Cannot edit src/stats.mjs: it has not been Read this turn. Use the Read tool first." }] }] },
      ],
    };
    const stream = await collect(acpBrainStream("chat-edit-recovery", "fake", null, req, cwd, new AbortController().signal));
    expect(stream.length).toBeGreaterThan(0);
    const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt?: number; text?: string });
    const lastPrompt = lines.filter((l) => l.text !== undefined).pop();
    expect(lastPrompt?.text).toContain("Cannot edit src/stats.mjs: it has not been Read this turn.");
    expect(lastPrompt?.text).toContain('To recover, first Read the file with: <tool_call>{"name": "Read", "arguments": {"file_path": "src/stats.mjs"}}</tool_call>');
  }, 60_000);
});
