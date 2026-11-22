/**
 * Every slash command answers in the app (not "not available"), /clear really empties what
 * the model sees, compaction survives a reload with the kept messages in order, and the
 * context meter reports the provider's own count.
 */
import { afterAll, describe, expect, it } from "vitest";
import { BUILTIN_COMMANDS } from "@harness-studio/harness";
import { createMockSession, makeTestApp, textScript, waitFor, type TestApp } from "./helpers.js";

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
