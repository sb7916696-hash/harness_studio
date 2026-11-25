/**
 * Every slash command answers in the app (not "not available"), /clear really empties what
 * the model sees, compaction survives a reload with the kept messages in order, and the
 * context meter reports the provider's own count.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BUILTIN_COMMANDS } from "@harness-studio/harness";
import { createMockSession, freshDir, makeTestApp, textScript, waitFor, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
afterAll(async () => {
  for (const app of apps) await app.app.close();
});

function fresh(): { app: TestApp; provider: ReturnType<TestApp["registerProvider"]> } {
  const app = makeTestApp();
  apps.push(app);
  const scripts = Array.from({ length: 12 }, (_, i) => textScript("answer " + i, 900 + i, 20)).flat();
  return { app, provider: app.registerProvider(scripts) };
}

function published(app: TestApp, kind: string): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  const hub = app.ctx.sessions.depsView.hub;
  const original = hub.publish.bind(hub);
  hub.publish = ((session: string, event: string, data: unknown) => {
    if (event === "session.updated" && (data as { kind?: string }).kind === kind) seen.push(data as Record<string, unknown>);
    return original(session, event, data);
  }) as typeof hub.publish;
  return seen;
}

const send = (app: TestApp, id: string, content: string) =>
  app.app.inject({ method: "POST", url: `/api/sessions/${id}/messages`, payload: { content } });
const idle = (app: TestApp, id: string) =>
  waitFor(async () => (await app.app.inject({ method: "GET", url: `/api/sessions/${id}` })).json<{ busy: boolean }>(), (d) => !d.busy, 10_000, "idle");

async function turn(app: TestApp, id: string, text: string): Promise<void> {
  const res = await send(app, id, text);
  expect(res.statusCode).toBe(202);
  await idle(app, id);
}

function userTexts(request: { messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> }): string[] {
  return request.messages.filter((m) => m.role === "user").flatMap((m) => m.blocks.filter((b) => b.kind === "text").map((b) => b.text ?? ""));
}

describe("slash commands in the app", () => {
  it("every built-in command answers, none says it is unavailable", async () => {
    const { app } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    await turn(app, id, "hello");
    for (const command of BUILTIN_COMMANDS) {
      if (command.name === "loop") continue; // needs arguments; covered elsewhere
      const res = await send(app, id, "/" + command.name);
      expect(res.statusCode, "/" + command.name + ": " + res.body).toBe(202);
    }
    await waitFor(() => outputs.length, (n) => n >= BUILTIN_COMMANDS.length - 1, 10_000, "command outputs");
    for (const out of outputs) {
      expect(String(out.output), String(out.command)).not.toMatch(/not available/);
    }
    const by = (name: string) => String(outputs.find((o) => o.command === "/" + name)?.output);
    expect(by("cost")).toMatch(/Tokens this session: 900 in, 20 out/);
    expect(by("todos")).toBe("No todos in this session.");
    expect(by("plan")).toMatch(/Plan mode on/);
    expect(by("doctor")).toMatch(/Model: mock\/mock-scripted/);
    expect(by("revert")).toMatch(/checkpoint/i);
    expect(by("memory")).toMatch(/AGENTS\.md/);
  });

  it("/clear empties what the model sees on the next turn", async () => {
    const { app, provider } = fresh();
    const id = await createMockSession(app);
    await turn(app, id, "remember the word pineapple");
    await turn(app, id, "second message");
    expect(userTexts(provider.requests.at(-1)!).join(" ")).toContain("pineapple");

    const budgets = published(app, "context.budget");
    await send(app, id, "/clear");
    await waitFor(() => budgets.length, (n) => n > 0, 5_000, "meter reset");
    expect(budgets[0]!.estimatedTokens).toBe(0);

    await turn(app, id, "fresh start");
    expect(userTexts(provider.requests.at(-1)!)).toEqual(["fresh start"]);
    // The transcript itself is kept for the user.
    const detail = (await app.app.inject({ method: "GET", url: `/api/sessions/${id}` })).json<{ messages: unknown[] }>();
    expect(detail.messages.length).toBeGreaterThan(3);
  });

  it("the context meter uses the provider's count of the last request", async () => {
    const { app } = fresh();
    const budgets = published(app, "context.budget");
    const id = await createMockSession(app);
    await turn(app, id, "hello");
    // 900 read + 20 written, as the mock provider reported it.
    expect(budgets.at(-1)?.estimatedTokens).toBe(920);
    // The estimate before the request counts the system prompt and tools, not just "hello".
    expect(Number(budgets[0]!.estimatedTokens)).toBeGreaterThan(100);
  });

  it("compaction survives a reload with the kept messages after the summary", async () => {
    const { app, provider } = fresh();
    const id = await createMockSession(app);
    for (let i = 0; i < 4; i++) await turn(app, id, "message number " + i);
    const compacted = await app.app.inject({ method: "POST", url: `/api/sessions/${id}/compact`, payload: {} });
    expect(compacted.statusCode).toBe(200);
    // A mode change rebuilds the loop from what was saved.
    await app.app.inject({ method: "PATCH", url: `/api/sessions/${id}`, payload: { mode: "acceptEdits" } });
    await turn(app, id, "after compaction");
    const texts = userTexts(provider.requests.at(-1)!);
    expect(texts[0]).toMatch(/Context compaction summary/);
    expect(texts.at(-1)).toBe("after compaction");
    expect(texts.filter((t) => /Context compaction summary/.test(t))).toHaveLength(1);
  });
});

describe("session-information commands show real content", () => {
  async function ask(app: TestApp, id: string, outputs: Array<Record<string, unknown>>, content: string): Promise<string> {
    const before = outputs.length;
    const res = await send(app, id, content);
    expect(res.statusCode, content + ": " + res.body).toBe(202);
    await waitFor(() => outputs.length, (n) => n > before, 5_000, content);
    return String(outputs.at(-1)!.output);
  }

  it("/status, /context, /config, /hooks, /skills, /tasks report this session", async () => {
    const { app } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    await turn(app, id, "hello there");

    const status = await ask(app, id, outputs, "/status");
    expect(status).toContain(id);
    expect(status).toContain("mock/mock-scripted");
    expect(status).toContain(app.workspace);
    expect(status).toMatch(/Mode:\s+default/);

    const context = await ask(app, id, outputs, "/context");
    expect(context).toMatch(/System prompt/);
    expect(context).toMatch(/Tool definitions/);
    expect(context).toMatch(/Conversation \(2 messages\)/);
    expect(context).toMatch(/provider counted it: 920 of /);

    const config = await ask(app, id, outputs, "/config");
    expect(config).toMatch(/Settings files/);
    expect(config).toContain(path.join(app.workspace, ".harness", "settings.json"));

    expect(await ask(app, id, outputs, "/hooks")).toMatch(/No hooks configured/);
    expect(await ask(app, id, outputs, "/tasks")).toMatch(/No background commands or jobs/);
  });

  it("/skills lists the skills found for the folder", async () => {
    const { app } = fresh();
    const skillDir = path.join(app.workspace, ".harness", "skills", "demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), ["---", "name: demo-skill", "description: Demo skill for the test", "---", "Do the demo.", ""].join("\n"));
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    const listing = await ask(app, id, outputs, "/skills");
    expect(listing).toContain("demo-skill: Demo skill for the test");
  });

  it("/hooks lists a configured hook by event", async () => {
    const { app } = fresh();
    fs.mkdirSync(path.join(path.dirname(app.dataDir), "home", ".harness"), { recursive: true });
    fs.writeFileSync(
      path.join(path.dirname(app.dataDir), "home", ".harness", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo audit-hook" }] }] } }),
    );
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    const text = await ask(app, id, outputs, "/hooks");
    expect(text).toMatch(/PreToolUse:/);
    expect(text).toContain("echo audit-hook");
  });

  it("/export writes the conversation as Markdown inside the workspace only", async () => {
    const { app } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    await turn(app, id, "export me please");
    const said = await ask(app, id, outputs, "/export notes.md");
    const file = path.join(app.workspace, "notes.md");
    expect(said).toContain(file);
    const md = fs.readFileSync(file, "utf-8");
    expect(md).toMatch(/## User/);
    expect(md).toContain("export me please");
    expect(md).toContain("answer 0");

    const defaulted = await ask(app, id, outputs, "/export");
    expect(defaulted).toContain(path.join(app.workspace, "session-" + id + ".md"));
    expect(fs.existsSync(path.join(app.workspace, "session-" + id + ".md"))).toBe(true);

    const outside = await send(app, id, "/export ../escape.md");
    expect(outside.statusCode).toBe(400);
    expect(fs.existsSync(path.join(app.workspace, "..", "escape.md"))).toBe(false);
  });

  it("/add-dir adds a folder for this session and refuses a missing one", async () => {
    const { app } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    const other = freshDir();
    expect(await ask(app, id, outputs, "/add-dir " + other)).toContain("Added " + other);
    expect(await ask(app, id, outputs, "/status")).toContain("Extra folders: " + other);
    expect(await ask(app, id, outputs, "/add-dir " + path.join(other, "nope"))).toMatch(/Not a folder/);
  });

  it("/output-style lists styles and switches the one in the prompt", async () => {
    const { app, provider } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    const list = await ask(app, id, outputs, "/output-style");
    expect(list).toContain("- concise: As few words as possible");
    expect(list).toMatch(/default \(current\)/);
    expect(await ask(app, id, outputs, "/output-style nonsense")).toMatch(/Unknown style/);
    expect(await ask(app, id, outputs, "/output-style concise")).toMatch(/set to concise/);
    expect(await ask(app, id, outputs, "/output-style")).toMatch(/concise \(current\)/);
    await turn(app, id, "hi");
    expect(JSON.stringify(provider.requests.at(-1))).toContain("Output style: Concise");
  });
});

describe("/export and /add-dir hardening (F14)", () => {
  async function ask(app: TestApp, id: string, outputs: Array<Record<string, unknown>>, content: string): Promise<string> {
    const before = outputs.length;
    const res = await send(app, id, content);
    expect(res.statusCode, content + ": " + res.body).toBe(202);
    await waitFor(() => outputs.length, (n) => n > before, 5_000, content);
    return String(outputs.at(-1)!.output);
  }

  it("/export refuses to overwrite without --force, and refuses protected folders and junctions", async () => {
    const { app } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    await turn(app, id, "export me please");
    await ask(app, id, outputs, "/export keep.md");
    const again = await send(app, id, "/export keep.md");
    expect(again.statusCode).toBe(400);
    expect(await ask(app, id, outputs, "/export keep.md --force")).toContain(path.join(app.workspace, "keep.md"));

    fs.writeFileSync(path.join(app.workspace, "package.json"), "{}");
    await ask(app, id, outputs, "/export package.json");
    expect(fs.readFileSync(path.join(app.workspace, "package.json"), "utf-8")).toBe("{}");

    fs.mkdirSync(path.join(app.workspace, ".git", "hooks"), { recursive: true });
    expect((await send(app, id, "/export .git/hooks/pre-commit")).statusCode).toBe(400);

    const outside = freshDir();
    fs.symlinkSync(outside, path.join(app.workspace, "jct"), "junction");
    expect((await send(app, id, "/export jct/x.md")).statusCode).toBe(400);
    expect(fs.existsSync(path.join(outside, "x.md"))).toBe(false);
  });

  it("/add-dir refuses the drive root and the home folder", async () => {
    const { app } = fresh();
    const outputs = published(app, "command.output");
    const id = await createMockSession(app);
    const os = await import("node:os");
    expect(await ask(app, id, outputs, "/add-dir " + path.parse(app.workspace).root)).toMatch(/Refused/);
    expect(await ask(app, id, outputs, "/add-dir " + os.homedir())).toMatch(/Refused/);
  });
});
