/**
 * The fixes for the failures of 2026-11-06/07, each tested on its own: files changed by an agent
 * are found by comparing with a snapshot; limits are told apart from their status and documented
 * wording only; a call's tokens are stored once; an agent behind an API key is labelled so.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionStore } from "@harness-studio/harness";
import { classifyUnavailable } from "../src/router/availability.js";
import { apiKeyBacking } from "../src/router/connect.js";
import { describeChanges, diffSnapshot, restoreSnapshot, takeSnapshot } from "../src/router/snapshot.js";
import { reportedFailure, structuredUsage } from "../src/router/cli-text.js";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

describe("snapshot before an agent edits, the real diff after", () => {
  it("finds every file added, removed and changed, and can put them back", () => {
    process.env.HARNESS_SNAPSHOT_DIR = tmp("snaps-");
    const root = tmp("proj-");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "a.js"), "a");
    fs.writeFileSync(path.join(root, "keep.txt"), "k");
    fs.writeFileSync(path.join(root, "gone.txt"), "g");
    const snap = takeSnapshot(root);
    // What agy did on 2026-11-07: deleted files, wrote new ones.
    fs.rmSync(path.join(root, "gone.txt"));
    fs.writeFileSync(path.join(root, "src", "a.js"), "changed");
    fs.writeFileSync(path.join(root, "new.js"), "n");
    const diff = diffSnapshot(snap);
    expect(diff).toEqual({ added: ["new.js"], removed: ["gone.txt"], modified: ["src/a.js"] });
    const text = describeChanges("agy", snap, diff);
    expect(text).toContain("Removed (1): gone.txt");
    expect(text).not.toMatch(/nothing changed/i);
    restoreSnapshot(snap);
    expect(diffSnapshot(snap)).toEqual({ added: [], removed: [], modified: [] });
    expect(fs.readFileSync(path.join(root, "gone.txt"), "utf8")).toBe("g");
  });

  it("keeps the copy outside the project, so deleting the project can't delete it", () => {
    process.env.HARNESS_SNAPSHOT_DIR = tmp("snaps-");
    const root = tmp("proj-");
    fs.writeFileSync(path.join(root, "x.txt"), "x");
    const snap = takeSnapshot(root);
    expect(path.resolve(snap.dir).startsWith(path.resolve(root))).toBe(false);
  });
});

describe("busy, rate limited and quota exhausted are told apart", () => {
  const now = Date.UTC(2026, 10, 8, 12, 0, 0);
  it("reads the errors seen on this machine correctly", () => {
    // OpenRouter, 2026-11-07: a daily cap worded as a rate limit, with a 429.
    expect(classifyUnavailable({ kind: "rate_limit", status: 429, detail: "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day" }, now)).toMatchObject({ state: "QUOTA_EXHAUSTED", until: Date.UTC(2026, 10, 9) });
    // Groq, 2026-11-07: a per-minute cap.
    expect(classifyUnavailable({ kind: "rate_limit", status: 413, detail: "Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Requested 9234" }, now)?.state).toBe("RATE_LIMITED");
    // Gemini, 2026-11-01.
    expect(classifyUnavailable({ detail: "You exceeded your current quota, please check your plan and billing details." }, now)?.state).toBe("QUOTA_EXHAUSTED");
    // OpenCode Zen, 2026-11-08.
    expect(classifyUnavailable({ kind: "invalid_request", detail: "Free usage limit reached. Free models work in OpenCode; subscribe to OpenCode Go to keep going" }, now)?.state).toBe("QUOTA_EXHAUSTED");
    // agy, 2026-11-06: busy, not a quota event.
    expect(classifyUnavailable({ detail: "503 No capacity available" }, now)?.state).toBe("BUSY");
    expect(classifyUnavailable({ kind: "overloaded", detail: "This model is currently experiencing high demand." }, now)?.state).toBe("BUSY");
    expect(classifyUnavailable({ detail: "Not logged in · Please run /login" }, now)?.state).toBe("AUTH");
  });

  it("waits as long as the provider says", () => {
    expect(classifyUnavailable({ kind: "rate_limit", status: 429, detail: "slow down", retryAfterMs: 30_000 }, now)).toMatchObject({ state: "RATE_LIMITED", until: now + 30_000 });
  });

  it("a plain answer or bad request is not an availability problem", () => {
    expect(classifyUnavailable({ kind: "invalid_request", detail: "The model does not support chat completions" }, now)).toBeNull();
  });
});

describe("token accounting", () => {
  it("stores a call once, with who answered", () => {
    const store = new SessionStore(":memory:");
    store.createSession({ id: "s1", workspace: "/w", title: null, mode: "default", provider_id: "router", model_id: "auto", agent_name: null });
    const row = { call_id: "agy-conv-1", app_id: "antigravity-cli", model_id: "gemini-3.8-flash-low", transport: "CLI-HEADLESS", input_tokens: 388_037, output_tokens: 19_972, source: "agent-report" };
    expect(store.recordUsageCall("s1", row)).toBe(true);
    // The same call reported again (what happened on 2026-11-06): ignored.
    expect(store.recordUsageCall("s1", row)).toBe(false);
    expect(store.sumUsage("s1")).toEqual({ input_tokens: 388_037, output_tokens: 19_972 });
  });

  it("reads agy's usage from its JSON field, not from text", () => {
    const out = JSON.stringify({ conversation_id: "c-9", status: "SUCCESS", response: "", usage: { input_tokens: 26666, output_tokens: 2841 } });
    expect(structuredUsage(out)).toEqual({ input: 26666, output: 2841, id: "c-9" });
    expect(structuredUsage("tokens used 12,345")).toBeNull();
  });
});

describe("an empty agent answer is a failure, never shown as the reply", () => {
  it("reads agy's empty SUCCESS with a denied action as a failure", () => {
    // What agy printed in the real run of 2026-11-08.
    const raw = JSON.stringify({ conversation_id: "ce0b", status: "SUCCESS", response: "", usage: { input_tokens: 18340, output_tokens: 6460 }, denied_actions: [{ action: "command", display_name: "RunCommand" }] });
    expect(reportedFailure(raw, 0)).toBe("empty answer: it tried its own RunCommand, which was denied (its tools are off)");
    expect(reportedFailure(JSON.stringify({ status: "SUCCESS", structured_output: { text: "ok", tool_calls: [] } }), 0)).toBeNull();
    expect(reportedFailure(JSON.stringify({ is_error: true, result: "Not logged in · Please run /login" }), 1)).toBe("Not logged in · Please run /login");
  });
});

describe("an agent behind an API key is labelled by what really answers", () => {
  it("reads Codex's model_provider from its own settings", () => {
    const home = tmp("home-");
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "openrouter/free"\nmodel_provider = "openrouter"\n');
    expect(apiKeyBacking("codex", home)).toBe('openrouter (model openrouter/free)');
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-5"\n');
    expect(apiKeyBacking("codex", home)).toBeNull();
  });
});
