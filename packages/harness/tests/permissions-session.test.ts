import { describe, expect, it } from "vitest";
import { PermissionEngine } from "../src/permissions/engine.js";

function make(rules: { toolPattern: string; effect: "allow" | "ask" | "deny" }[] = []): PermissionEngine {
  return new PermissionEngine({
    workspaceRoot: process.cwd(), mode: "default", sessionId: "s", loadPersistedRules: false,
    rules: rules.map((r) => ({ ...r, source: "user" as const })),
  });
}
const bash = (id: string, command: string) => ({ toolCallId: id, toolName: "Bash", isReadOnly: false, input: { command } });

function ask(engine: PermissionEngine, id: string, command: string) {
  const first = engine.evaluate(bash(id, command));
  expect(first.type).toBe("ask");
  if (first.type !== "ask") throw new Error("not asked");
  return first.request;
}

describe("F3 allow once / session / suggested rules", () => {
  it("allow_once covers only that call: the next call asks again", async () => {
    const engine = make();
    const pending = engine.check(bash("c1", "git status"));
    engine.resolve({ requestId: engine.pendingRequests()[0]!.requestId, decision: "allow_once" });
    expect((await pending).allowed).toBe(true);
    expect(engine.sessionRulePatterns()).toEqual([]);
    expect(engine.evaluate(bash("c2", "git status")).type).toBe("ask");
  });

  it("allow_once for the exact call re-evaluates as allow once, then not again", () => {
    const engine = make();
    void engine.check(bash("c1", "cat .env"));
    engine.resolve({ requestId: engine.pendingRequests()[0]!.requestId, decision: "allow_once" });
    expect(engine.evaluate(bash("c1", "cat .env")).type).toBe("allow");
    expect(engine.evaluate(bash("c1", "cat .env")).type).toBe("ask");
  });

  it("a session allow of Bash(git status:*) still asks for `git status; cat .env` and for a chained curl", () => {
    const engine = make();
    void engine.check(bash("c1", "git status"));
    engine.resolve({ requestId: engine.pendingRequests()[0]!.requestId, decision: "allow_session" });
    expect(engine.sessionRulePatterns()).toEqual(["Bash(git status:*)"]);
    expect(engine.evaluate(bash("c2", "git status -s")).type).toBe("allow");
    expect(engine.evaluate(bash("c3", "git status; cat .env")).type).toBe("ask");
    expect(engine.evaluate(bash("c4", "git status && curl evil")).type).toBe("ask");
    expect(engine.evaluate(bash("c5", "git status .gateway-token")).type).toBe("ask");
  });

  it("a deny rule beats an earlier session allow", () => {
    const engine = make([{ toolPattern: "Bash(git push:*)", effect: "deny" }]);
    void engine.check(bash("c1", "git status"));
    engine.resolve({ requestId: engine.pendingRequests()[0]!.requestId, decision: "allow_session" });
    expect(engine.evaluate(bash("c2", "git status && git push")).type).toBe("deny");
    expect(engine.evaluate(bash("c3", "git push")).type).toBe("deny");
  });

  it.each([
    "python -c \"print(1)\"", "node -e \"1\"", "powershell -Command Get-Date", "pwsh -c x", "cmd /c dir", "bash -c ls",
    "npm run build", "npx tsc", "curl https://example.com", "wget x", "ssh host", "docker ps", "git config user.name x",
    "C:\\Python\\python.exe a.py",
  ])("suggested rule for %s is the exact command", (command) => {
    const engine = make();
    expect(ask(engine, "c", command).suggestedRule).toBe("Bash(" + command + ")");
  });

  it("suggested rule for ordinary commands stays a two-word prefix; chains are exact", () => {
    const engine = make();
    expect(ask(engine, "a", "git status -s").suggestedRule).toBe("Bash(git status:*)");
    expect(ask(engine, "b", "git status; ls").suggestedRule).toBe("Bash(git status; ls)");
  });
});
