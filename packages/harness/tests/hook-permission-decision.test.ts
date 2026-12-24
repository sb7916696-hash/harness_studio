/**
 * A PreToolUse hook may settle the permission question itself, in both directions: approve a call
 * so the user is not interrupted, or insist the user is asked even where the mode would have
 * decided alone. Neither may ever approve desktop control, which is always the user's own call.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRunner } from "../src/hooks/runner.js";
import type { HookConfig } from "../src/hooks/config.js";
import { PermissionEngine } from "../src/permissions/engine.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "hns-hookperm-"));
process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

/** A command hook that prints a fixed PreToolUse answer. */
const answering = (answer: unknown, matcher?: string): HookConfig =>
  ({
    event: "PreToolUse",
    ...(matcher !== undefined ? { matcher } : {}),
    command: process.execPath,
    args: ["-e", "process.stdout.write(process.argv[1])", JSON.stringify(answer)],
    timeout: 20,
  }) as unknown as HookConfig;

const allowOutput = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
const askOutput = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } };

const runner = (...configs: HookConfig[]): HookRunner => new HookRunner({ configs, sessionId: "s", cwd: dir });

const engine = (mode: "default" | "acceptEdits" | "bypass" = "default"): PermissionEngine =>
  new PermissionEngine({ workspaceRoot: dir, mode, sessionId: "s", headlessAutoDeny: true, loadPersistedRules: false });

const call = (toolName: string, input: Record<string, unknown> = { command: "echo hi" }) => ({
  toolName,
  input,
  isReadOnly: false,
  toolCallId: "c1",
});

describe("a hook's allow/ask answer", () => {
  it("carries allow out of the PreToolUse outcome", async () => {
    expect((await runner(answering(allowOutput)).fire("PreToolUse", { toolName: "Bash" })).permissionDecision).toBe("allow");
  });

  it("carries ask out of the PreToolUse outcome", async () => {
    expect((await runner(answering(askOutput)).fire("PreToolUse", { toolName: "Bash" })).permissionDecision).toBe("ask");
  });

  it("lets one hook's ask stand even when another allows", async () => {
    const out = await runner(answering(allowOutput), answering(askOutput)).fire("PreToolUse", { toolName: "Bash" });
    expect(out.permissionDecision).toBe("ask");
  });

  it("says nothing when no hook answered", async () => {
    expect((await runner().fire("PreToolUse", { toolName: "Bash" })).permissionDecision).toBeUndefined();
  });

  it("approves a call the mode would have asked about, without disturbing the user", async () => {
    let asked = false;
    const e = engine();
    e.onRequest = () => {
      asked = true;
    };
    expect((await e.check(call("Bash"), { hookDecision: "allow" })).allowed).toBe(true);
    expect(asked).toBe(false);
  });

  it("still refuses what the rules deny, whatever a hook says", async () => {
    // Reading a .env file is a built-in deny: a hook cannot talk it into running.
    const card = await engine().check(call("Read", { file_path: path.join(dir, ".env") }), { hookDecision: "allow" });
    expect(card.allowed).toBe(false);
  });

  it("asks the user when a hook says ask, even in headless mode", async () => {
    const e = engine();
    let asked = false;
    e.onRequest = () => {
      asked = true;
    };
    // Headless auto-deny answers an ask with a refusal; the important part is that it was asked
    // rather than decided silently.
    const result = await e.check(call("Bash"), { hookDecision: "ask" });
    expect(asked).toBe(true);
    expect(result.allowed).toBe(false);
  });

  it("does not let any hook approve desktop control", async () => {
    const e = engine("bypass");
    expect((await e.check(call("Computer", { action: "click" }), { hookDecision: "allow" })).allowed).toBe(false);
  });
});
