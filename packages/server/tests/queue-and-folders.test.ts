/**
 * Sending messages during a run, and choosing the folder to work in.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockProvider, testRegistry, type MockStep } from "@harness-studio/test-support";
import { buildApp, type BuiltApp } from "../src/app.js";
import { MemorySecretStore, Vault } from "../src/vault/vault.js";
import { browseDirectory, initialWorkspace, projectContext, recentWorkspaces, rememberWorkspace } from "../src/workspace-state.js";

interface Fixture extends BuiltApp {
  home: string;
  workspace: string;
  provider: MockProvider;
}

const open: BuiltApp[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.app.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function start(scripts: MockStep[][] = [], delayMs = 0): Fixture {
  const home = tempDir("vel-q-home-");
  const workspace = tempDir("vel-q-ws-");
  const registry = testRegistry();
  const provider = new MockProvider({ scripts, delayMs });
  registry.register(provider);
  const built = buildApp({
    workspaceRoot: workspace,
    host: "127.0.0.1",
    port: 4747,
    version: "test",
    userHome: home,
    dataDir: home,
    dbPath: path.join(home, "h.db"),
    vault: new Vault({ dataDir: home, keyring: new MemorySecretStore() }),
    catalog: [],
    registry,
    log: () => undefined,
  });
  open.push(built);
  return { ...built, home, workspace, provider };
}

async function session(fx: Fixture): Promise<string> {
  const res = await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: fx.workspace, providerId: "mock", modelId: "mock-scripted", mode: "bypass" } });
  return res.json<{ id: string }>().id;
}

const send = (fx: Fixture, id: string, content: string) =>
  fx.app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { content } });
const detail = async (fx: Fixture, id: string) =>
  (await fx.app.inject({ method: "GET", url: "/api/sessions/" + id })).json<{ busy: boolean; queuedMessages: Array<{ id: string; text: string }>; messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> }>();

async function until(check: () => Promise<boolean> | boolean, ms = 8000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const say = (text: string): MockStep[] => [{ type: "text", chunks: text.split(" ").map((w) => w + " ") }, { type: "finish", reason: "stop" }];
const userTexts = (d: Awaited<ReturnType<typeof detail>>) =>
  d.messages.filter((m) => m.role === "user").flatMap((m) => m.blocks.flatMap((b) => (b.kind === "text" ? [b.text as string] : [])));

describe("sending during a run", () => {
  it("is accepted and answered in the same run, and shows as queued until then", async () => {
    const fx = start([say("first answer goes here slowly"), say("second answer")], 60);
    const id = await session(fx);
    expect((await send(fx, id, "first")).statusCode).toBe(202);
    await until(async () => (await detail(fx, id)).busy);

    const second = await send(fx, id, "second");
    expect(second.statusCode).toBe(202);
    expect(second.json<{ queued?: boolean }>().queued).toBe(true);
    expect((await detail(fx, id)).queuedMessages.map((m) => m.text)).toEqual(["second"]);

    await until(async () => !(await detail(fx, id)).busy);
    const done = await detail(fx, id);
    expect(done.queuedMessages).toEqual([]);
    expect(userTexts(done)).toEqual(["first", "second"]);
    expect(fx.provider.requests.length).toBe(2);
  });

  it("names a new session after its first message, and leaves a chosen name alone", async () => {
    const fx = start([say("ok"), say("ok")]);
    const id = await session(fx);
    await send(fx, id, "Build a small shop\nwith a database");
    await until(async () => !(await detail(fx, id)).busy);
    const title = async () => (await fx.app.inject({ method: "GET", url: "/api/sessions/" + id })).json<{ title: string }>().title;
    expect(await title()).toBe("Build: small shop");
    await send(fx, id, "and another thing");
    await until(async () => !(await detail(fx, id)).busy);
    expect(await title()).toBe("Build: small shop");
  });

  it("can be taken back before it is read", async () => {
    const fx = start([say("a long answer that takes a while to arrive here"), say("never used")], 80);
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "changed my mind");
    const queued = (await detail(fx, id)).queuedMessages[0]?.id as string;
    expect((await fx.app.inject({ method: "DELETE", url: "/api/sessions/" + id + "/queue/" + queued })).statusCode).toBe(200);
    expect((await fx.app.inject({ method: "DELETE", url: "/api/sessions/" + id + "/queue/" + queued })).statusCode).toBe(404);
    await until(async () => !(await detail(fx, id)).busy);
    expect(userTexts(await detail(fx, id))).toEqual(["first"]);
  });

  it("Stop ends the current work, then sends what was queued", async () => {
    const fx = start([say("a long answer that takes a while to arrive here"), say("answer to the queued one")], 80);
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "keep this");
    await fx.app.inject({ method: "POST", url: "/api/sessions/" + id + "/abort" });
    await until(async () => userTexts(await detail(fx, id)).includes("keep this"));
    await until(async () => !(await detail(fx, id)).busy);
    const done = await detail(fx, id);
    expect(done.queuedMessages).toEqual([]);
    expect(JSON.stringify(done.messages)).toContain("answer to the queued one");
  });

  it("Stop during a running command still gets what's queued answered", async () => {
    const slow: MockStep[] = [{ type: "tool", name: "Bash", input: { command: 'node -e "setTimeout(()=>{},30000)"' } }, { type: "finish", reason: "tool_use" }];
    const fx = start([slow, say("answer to the queued one")]);
    const id = await session(fx);
    await send(fx, id, "first");
    await until(() => fx.provider.requests.length === 1);
    await new Promise((r) => setTimeout(r, 800));
    await send(fx, id, "keep this");
    await fx.app.inject({ method: "POST", url: "/api/sessions/" + id + "/abort" });
    await until(async () => JSON.stringify((await detail(fx, id)).messages).includes("answer to the queued one"), 15000);
    expect(fx.provider.requests.length).toBe(2);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("keep this");
  }, 25000);

  it("runs what's queued next when the run ends on an error", async () => {
    const fx = start([[{ type: "text", chunks: ["partial ", "text ", "before ", "the ", "failure "] }, { type: "error", detail: "boom" }], say("recovered")], 60);
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "second");
    await until(async () => userTexts(await detail(fx, id)).includes("second") && !(await detail(fx, id)).busy);
    expect(fx.provider.requests.length).toBe(2);
  });

});

/** Stands in for a program a run would be waiting on. */
const waitOn = (fx: Fixture, extra: Record<string, unknown> = {}): MockStep[] => {
  fs.writeFileSync(path.join(fx.workspace, "slow.js"), "console.log('started');setTimeout(()=>{},60000)");
  return [{ type: "tool", name: "Bash", input: { command: "node slow.js", ...extra } }, { type: "finish", reason: "tool_use" }];
};
const backgroundRunning = async (fx: Fixture) =>
  (await fx.app.inject({ method: "GET", url: "/api/processes" })).json<{ processes: Array<{ running: boolean; command: string }> }>().processes.filter((p) => p.running && p.command === "node slow.js");
/** Everything the hub was asked to publish, as `session.updated` payloads of one kind. */
function published(fx: Fixture, kind: string): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  const hub = fx.ctx.sessions.depsView.hub;
  const original = hub.publish.bind(hub);
  hub.publish = ((session: string, event: string, data: unknown) => {
    if (event === "session.updated" && (data as { kind?: string }).kind === kind) seen.push(data as Record<string, unknown>);
    return original(session, event, data);
  }) as typeof hub.publish;
  return seen;
}
const post = (fx: Fixture, id: string, action: string) => fx.app.inject({ method: "POST", url: "/api/sessions/" + id + "/" + action });

describe("commands typed during a run", () => {
  it("wait for the run to end, then run in the order they were typed", async () => {
    const fx = start([say("a long answer that takes a while to arrive here"), say("the note was run")], 80);
    fs.mkdirSync(path.join(fx.workspace, ".harness", "commands"), { recursive: true });
    fs.writeFileSync(path.join(fx.workspace, ".harness", "commands", "note.md"), "Write a note about $ARGUMENTS");
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);

    for (const command of ["/help", "/note lemons", "/agents"]) {
      const res = await send(fx, id, command);
      expect(res.statusCode).toBe(202);
      expect(res.json<{ queued?: boolean }>().queued).toBe(true);
    }
    const queued = (await detail(fx, id)).queuedMessages as Array<{ text: string; kind: string }>;
    expect(queued.map((q) => q.text)).toEqual(["/help", "/note lemons", "/agents"]);
    expect(queued.every((q) => q.kind === "command")).toBe(true);
    expect(outputs).toEqual([]);

    await until(async () => outputs.length === 2 && !(await detail(fx, id)).busy);
    const done = await detail(fx, id);
    expect(done.queuedMessages).toEqual([]);
    // /help runs as the first run ends, /note starts a run, and /agents waits for that one too.
    expect(outputs.map((o) => o.command)).toEqual(["/help", "/agents"]);
    expect(userTexts(done)).toEqual(["first", "Write a note about lemons"]);
    expect(fx.provider.requests.length).toBe(2);
  });

  it("don't hold up messages, which the agent still reads during the run", async () => {
    const fx = start([say("a long answer that takes a while to arrive here"), say("answered")], 80);
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "/help");
    await send(fx, id, "also this");
    await until(() => fx.provider.requests.length === 2);
    expect(outputs).toEqual([]);
    await until(async () => outputs.length === 1 && !(await detail(fx, id)).busy);
    expect(userTexts(await detail(fx, id))).toEqual(["first", "also this"]);
  });

  it("still run after Stop", async () => {
    const fx = start([say("a long answer that takes a while to arrive here")], 80);
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "/help");
    await post(fx, id, "abort");
    await until(async () => outputs.length === 1 && !(await detail(fx, id)).busy);
  });

  it("refuses one nothing would run when it's typed, and a queued one can be taken back", async () => {
    const fx = start([say("a long answer that takes a while to arrive here")], 80);
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);

    const typo = await send(fx, id, "/no-such-command");
    expect(typo.statusCode).toBe(400);
    expect(typo.json<{ error: { message: string } }>().error.message).toContain("/no-such-command");

    await send(fx, id, "/help");
    const queued = (await detail(fx, id)).queuedMessages[0]?.id as string;
    expect((await fx.app.inject({ method: "DELETE", url: "/api/sessions/" + id + "/queue/" + queued })).statusCode).toBe(200);
    await until(async () => !(await detail(fx, id)).busy);
    expect(outputs).toEqual([]);
  });

  it("report a failure in the conversation, as nobody is waiting on the request", async () => {
    const fx = start([say("a long answer that takes a while to arrive here")], 80);
    fs.mkdirSync(path.join(fx.workspace, ".harness", "commands"), { recursive: true });
    const broken = path.join(fx.workspace, ".harness", "commands", "broken.md");
    fs.writeFileSync(broken, "Read @missing.txt");
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    expect((await send(fx, id, "/broken")).statusCode).toBe(202);
    await until(async () => !(await detail(fx, id)).busy);
    expect(outputs.map((o) => o.command)).toEqual(["/broken"]);
    expect(outputs[0]?.output).toContain("not found");
    expect((await detail(fx, id)).queuedMessages).toEqual([]);
  });

  it("run straight away when nothing is running", async () => {
    const fx = start();
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    const res = await send(fx, id, "/help");
    expect(res.json<{ turnId: string; queued?: boolean }>().turnId).toMatch(/^cmd_/);
    expect(res.json<{ queued?: boolean }>().queued).toBeUndefined();
    expect(outputs.length).toBe(1);
  });
});

describe("moving a command to the background", () => {
  it("at its timeout lets the run carry on, and the program keeps going", async () => {
    const fx = start();
    fx.provider.pushScript(waitOn(fx, { timeout: 1_000 }));
    fx.provider.pushScript(say("carried on"));
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 2, 15_000);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("moved to the background");
    expect((await backgroundRunning(fx)).length).toBe(1);
  }, 25_000);

  it("by hand does the same, and says when there was nothing to move", async () => {
    const fx = start();
    fx.provider.pushScript(waitOn(fx));
    fx.provider.pushScript(say("carried on"));
    const id = await session(fx);
    expect((await post(fx, id, "background")).json<{ moved: number }>().moved).toBe(0);

    await send(fx, id, "first");
    await until(() => fx.provider.requests.length === 1);
    await new Promise((r) => setTimeout(r, 500));
    const res = await post(fx, id, "background");
    expect(res.statusCode).toBe(200);
    expect(res.json<{ moved: number }>().moved).toBe(1);
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 2, 15_000);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("The user moved this command to the background");
    expect((await backgroundRunning(fx)).length).toBe(1);
    expect((await post(fx, id, "background")).json<{ moved: number }>().moved).toBe(0);
  }, 25_000);
});

describe("/model during a run", () => {
  it("runs straight away, the run's next request uses it, and Stop still reaches the run", async () => {
    const fx = start();
    fx.provider.pushScript(waitOn(fx, { timeout: 1_500 }));
    fx.provider.pushScript(waitOn(fx));
    const id = await session(fx);
    await send(fx, id, "first");
    await until(() => fx.provider.requests.length === 1);
    const res = await send(fx, id, "/model mock/other-model");
    expect(res.statusCode).toBe(202);
    expect(res.json<{ queued?: boolean }>().queued).toBeUndefined();
    expect((await detail(fx, id)).queuedMessages).toEqual([]);
    await until(() => fx.provider.requests.length === 2, 15_000);
    expect(fx.provider.requests[0]?.model).toBe("mock-scripted");
    expect(fx.provider.requests[1]?.model).toBe("other-model");

    await new Promise((r) => setTimeout(r, 300));
    await post(fx, id, "abort");
    await until(async () => !(await detail(fx, id)).busy, 15_000);
    expect(fx.provider.requests.length).toBe(2);
  }, 30_000);
});

describe("! shell commands", () => {
  const inDefaultMode = async (fx: Fixture) =>
    (await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: fx.workspace, providerId: "mock", modelId: "mock-scripted", mode: "default" } })).json<{ id: string }>().id;

  it("run without asking, join the conversation, and the agent responds", async () => {
    const fx = start([say("I see forty two")]);
    const id = await inDefaultMode(fx);
    const res = await send(fx, id, '! node -p "6*7"');
    expect(res.statusCode).toBe(202);
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 1, 15_000);
    const sent = JSON.stringify(fx.provider.requests[0]?.messages);
    expect(sent).toContain("I ran this in the shell myself");
    expect(sent).toContain("42");
    expect((await detail(fx, id)).messages.some((m) => m.role === "user" && JSON.stringify(m.blocks).includes("42"))).toBe(true);
  }, 25_000);

  it("wait for the end of a run when typed during one, in order with other commands", async () => {
    const fx = start([say("a long answer that takes a while to arrive here"), say("saw the output")], 80);
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "/help");
    expect((await send(fx, id, '!node -p "6*7"')).json<{ queued?: boolean }>().queued).toBe(true);
    const queued = (await detail(fx, id)).queuedMessages as Array<{ text: string; kind: string }>;
    expect(queued.map((q) => q.kind)).toEqual(["command", "command"]);
    await until(async () => fx.provider.requests.length === 2 && !(await detail(fx, id)).busy, 15_000);
    expect(outputs.map((o) => o.command)).toEqual(["/help"]);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("42");
  }, 25_000);

  it("Stop ends one with no model call, and the next message still works", async () => {
    const fx = start([say("still fine")]);
    fs.writeFileSync(path.join(fx.workspace, "slow.js"), "setTimeout(()=>{},60000)");
    const id = await session(fx);
    await send(fx, id, "!node slow.js");
    await until(async () => (await detail(fx, id)).busy);
    await new Promise((r) => setTimeout(r, 500));
    await post(fx, id, "abort");
    await until(async () => !(await detail(fx, id)).busy, 15_000);
    expect(fx.provider.requests.length).toBe(0);
    await send(fx, id, "hello again");
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 1);
    expect(JSON.stringify((await detail(fx, id)).messages)).toContain("still fine");
  }, 25_000);

  it("can be moved to the background like any other command", async () => {
    const fx = start([say("carried on")]);
    fs.writeFileSync(path.join(fx.workspace, "slow.js"), "setTimeout(()=>{},60000)");
    const id = await session(fx);
    await send(fx, id, "!node slow.js");
    await new Promise((r) => setTimeout(r, 500));
    expect((await post(fx, id, "background")).json<{ moved: number }>().moved).toBe(1);
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 1, 15_000);
    expect(JSON.stringify(fx.provider.requests[0]?.messages)).toContain("moved this command to the background");
  }, 25_000);

  it("a lone ! is just a message", async () => {
    const fx = start([say("ok")]);
    const id = await session(fx);
    await send(fx, id, "!");
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 1);
    expect(userTexts(await detail(fx, id))).toEqual(["!"]);
  });
});

describe("sending queued messages now", () => {
  it("interrupts the run when a ! command is queued ahead of them", async () => {
    const fx = start();
    fx.provider.pushScript(waitOn(fx));
    fx.provider.pushScript(say("saw the output"));
    const id = await session(fx);
    await send(fx, id, "first");
    await until(() => fx.provider.requests.length === 1);
    await new Promise((r) => setTimeout(r, 500));
    await send(fx, id, '!node -p "6*7"');
    await send(fx, id, "and this");
    expect((await post(fx, id, "send-now")).json<{ moved: number; interrupted: boolean }>()).toEqual({ moved: 0, interrupted: true });
    await until(async () => !(await detail(fx, id)).busy && userTexts(await detail(fx, id)).includes("and this"), 20_000);
    expect((await backgroundRunning(fx)).length).toBe(0);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("42");
  }, 30_000);

  it("a second command from the same step doesn't hold them up", async () => {
    const fx = start();
    fs.writeFileSync(path.join(fx.workspace, "slow.js"), "setTimeout(()=>{},60000)");
    fx.provider.pushScript([
      { type: "tool", name: "Bash", input: { command: "node slow.js" } },
      { type: "tool", name: "Bash", input: { command: "node slow.js" } },
      { type: "finish", reason: "tool_use" },
    ]);
    fx.provider.pushScript(say("read it"));
    const id = await session(fx);
    await send(fx, id, "first");
    await until(() => fx.provider.requests.length === 1);
    await new Promise((r) => setTimeout(r, 500));
    await send(fx, id, "do this now");
    expect((await post(fx, id, "send-now")).json<{ moved: number }>().moved).toBe(1);
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 2, 15_000);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("do this now");
    expect((await backgroundRunning(fx)).length).toBe(2);
  }, 25_000);

  it("moves a running command aside, and the agent reads them in the same run", async () => {
    const fx = start();
    fx.provider.pushScript(waitOn(fx));
    fx.provider.pushScript(say("read it"));
    const id = await session(fx);
    await send(fx, id, "first");
    await until(() => fx.provider.requests.length === 1);
    await new Promise((r) => setTimeout(r, 500));
    await send(fx, id, "do this now");

    const res = await post(fx, id, "send-now");
    expect(res.statusCode).toBe(200);
    expect(res.json<{ moved: number; interrupted: boolean }>()).toEqual({ moved: 1, interrupted: false });
    await until(async () => !(await detail(fx, id)).busy && fx.provider.requests.length === 2, 15_000);
    expect(JSON.stringify(fx.provider.requests[1]?.messages)).toContain("do this now");
    expect((await backgroundRunning(fx)).length).toBe(1);
    expect(userTexts(await detail(fx, id))).toEqual(["first", "do this now"]);
  }, 25_000);

  it("interrupts a model mid-reply, and they go next", async () => {
    const fx = start([say("a very long answer that really does take quite a while to arrive here in the end"), say("answered at once")], 150);
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "do this now");
    const res = await post(fx, id, "send-now");
    expect(res.json<{ moved: number; interrupted: boolean }>()).toEqual({ moved: 0, interrupted: true });
    await until(async () => userTexts(await detail(fx, id)).includes("do this now") && !(await detail(fx, id)).busy);
    expect(JSON.stringify((await detail(fx, id)).messages)).toContain("answered at once");
  });

  it("leaves the run alone when no message is waiting, as commands wait for its end regardless", async () => {
    const fx = start([say("an answer that takes a little while to arrive here")], 80);
    const outputs = published(fx, "command.output");
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    await send(fx, id, "/help");
    expect((await post(fx, id, "send-now")).json<{ moved: number; interrupted: boolean }>()).toEqual({ moved: 0, interrupted: false });
    expect(outputs).toEqual([]);
    await until(async () => outputs.length === 1 && !(await detail(fx, id)).busy);
    expect(JSON.stringify((await detail(fx, id)).messages)).toContain("arrive here");
  });

  it("does nothing when nothing is running", async () => {
    const fx = start();
    const id = await session(fx);
    expect((await post(fx, id, "send-now")).json<{ moved: number; interrupted: boolean }>()).toEqual({ moved: 0, interrupted: false });
  });
});

describe("choosing a folder", () => {
  it("offers to create a folder that doesn't exist, then uses it for new sessions", async () => {
    const fx = start();
    const target = path.join(fx.home, "brand", "new");
    const refused = await fx.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: target } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe("workspace.not_found");
    expect(fs.existsSync(target)).toBe(false);

    const created = await fx.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: target, create: true } });
    expect(created.statusCode).toBe(200);
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fx.ctx.workspace.path).toBe(target);
    expect(recentWorkspaces(fx.home)).toEqual([target]);
    expect((await fx.app.inject({ method: "GET", url: "/api/workspace/recent" })).json<{ recent: string[] }>().recent).toEqual([target]);
  });

  it("a session's tools work in that session's folder, wherever the app has since moved to", async () => {
    const fx = start();
    const other = tempDir("vel-q-other-");
    fx.provider.pushScript([{ type: "tool", name: "Bash", input: { command: 'node -p "process.cwd()"' } }, { type: "finish", reason: "tool_use" }]);
    fx.provider.pushScript(say("done"));
    await fx.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: other } });
    const res = await fx.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: other, providerId: "mock", modelId: "mock-scripted", mode: "bypass" } });
    const id = res.json<{ id: string }>().id;
    await send(fx, id, "where are you");
    await until(async () => (await detail(fx, id)).messages.some((m) => m.role === "assistant" && m.blocks.some((b) => b.text?.includes("done"))));
    const out = JSON.stringify((await fx.app.inject({ method: "GET", url: "/api/sessions/" + id })).json<{ toolCalls: unknown[] }>().toolCalls);
    expect(out.toLowerCase().replace(/\\\\/g, "/")).toContain(path.basename(other).toLowerCase());
    expect(fx.provider.requests[0]?.system).toContain(other);
    expect(fx.provider.requests[0]?.system).not.toContain(fx.workspace);
  });

  it("refuses to leave while a run is going", async () => {
    const fx = start([say("a long answer that takes a while to arrive here")], 80);
    const id = await session(fx);
    await send(fx, id, "first");
    await until(async () => (await detail(fx, id)).busy);
    const res = await fx.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: fx.home } });
    expect(res.statusCode).toBe(409);
    expect(fx.ctx.workspace.path).toBe(path.resolve(fx.workspace));
  });

  it("lists the folders inside one, hiding system ones", () => {
    const root = tempDir("vel-q-browse-");
    for (const name of ["apple", "banana", ".git", "node_modules", "$Recycle"]) fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, "file.txt"), "");
    const res = browseDirectory(root);
    expect(res.dirs).toEqual(["apple", "banana"]);
    expect(res.parent).toBe(path.dirname(root));
  });

  it("the browse route explains a bad path", async () => {
    const fx = start();
    const bad = await fx.app.inject({ method: "GET", url: "/api/workspace/browse?path=" + encodeURIComponent(path.join(fx.home, "nope")) });
    expect(bad.statusCode).toBe(400);
    const good = await fx.app.inject({ method: "GET", url: "/api/workspace/browse?path=" + encodeURIComponent(fx.home) });
    expect(good.json<{ path: string }>().path).toBe(path.resolve(fx.home));
  });
});

describe("which folder to open", () => {
  it("started in a project: that project", () => {
    const project = tempDir("vel-q-proj-");
    const home = tempDir("vel-q-h-");
    rememberWorkspace(home, tempDir("vel-q-last-"));
    expect(initialWorkspace(project, home)).toBe(project);
  });

  it("started from Harness-Studio's folder: the last one used, never Harness-Studio itself", () => {
    const app = tempDir("vel-q-app-");
    fs.mkdirSync(path.join(app, "packages", "harness"), { recursive: true });
    fs.writeFileSync(path.join(app, "packages", "harness", "package.json"), "{}");
    const home = tempDir("vel-q-h-");

    const first = initialWorkspace(app, home);
    expect(first).toBe(path.join(home, "Harness-Studio Projects"));
    expect(fs.statSync(first).isDirectory()).toBe(true);

    const last = tempDir("vel-q-last-");
    rememberWorkspace(home, last);
    expect(initialWorkspace(app, home)).toBe(last);

    fs.rmSync(last, { recursive: true, force: true });
    expect(initialWorkspace(app, home)).toBe(path.join(home, "Harness-Studio Projects"));
    expect(recentWorkspaces(home)).toEqual([]);
  });
});

describe("background processes", () => {
  it("are listed and can be stopped", async () => {
    const fx = start();
    const { bashTool } = await import("@harness-studio/harness/dist/tools/bash.js");
    const script = path.join(fx.workspace, "s.js");
    fs.writeFileSync(script, "console.log('up');setInterval(()=>{},1000)");
    const started = await bashTool.execute({ command: "node s.js", run_in_background: true }, { workspaceRoot: fx.workspace, readFiles: new Map(), signal: new AbortController().signal });
    const id = /bash_\w+/.exec(started.text)?.[0] as string;
    const list = async () => (await fx.app.inject({ method: "GET", url: "/api/processes" })).json<{ processes: Array<{ id: string; running: boolean; tail: string }> }>().processes.find((p) => p.id === id);
    await until(async () => (await list())?.tail.includes("up") === true);
    expect((await list())?.running).toBe(true);
    expect((await fx.app.inject({ method: "POST", url: "/api/processes/" + id + "/stop" })).statusCode).toBe(200);
    await until(async () => (await list())?.running === false);
    expect((await fx.app.inject({ method: "POST", url: "/api/processes/nope/stop" })).statusCode).toBe(404);
  });
});

describe("the context size of a project", () => {
  const ask = process.env.HARNESS_ASK_FIRST;
  afterEach(() => {
    if (ask === undefined) delete process.env.HARNESS_ASK_FIRST;
    else process.env.HARNESS_ASK_FIRST = ask;
  });
  const view = async (fx: Fixture) => (await fx.app.inject({ method: "GET", url: "/api/workspace" })).json<{ contextWindow: number | null; askContext: boolean }>();

  it("is asked once for a new project, kept for all its sessions, and separate for each project", async () => {
    process.env.HARNESS_ASK_FIRST = "1";
    const fx = start();
    expect(await view(fx)).toMatchObject({ contextWindow: null, askContext: true });
    // Opening a session alone is not work: a page closed before the answer asks again.
    await session(fx);
    expect((await view(fx)).askContext).toBe(true);
    const wrong = await fx.app.inject({ method: "PUT", url: "/api/workspace/context", payload: { contextWindow: 5 } });
    expect(wrong.statusCode).toBe(400);
    const saved = await fx.app.inject({ method: "PUT", url: "/api/workspace/context", payload: { contextWindow: 1_000_000 } });
    expect(saved.json()).toMatchObject({ contextWindow: 1_000_000, askContext: false });
    await session(fx);
    expect(await view(fx)).toMatchObject({ contextWindow: 1_000_000, askContext: false });
    // The router works with it; the project folder itself is left as it was.
    const router = (await fx.app.inject({ method: "GET", url: "/api/providers" })).json<{ providers: Array<{ id: string; models: Array<{ contextWindow: number }> }> }>().providers.find((p) => p.id === "router");
    expect(router!.models[0]!.contextWindow).toBe(1_000_000);
    expect(fs.readdirSync(fx.workspace)).toEqual([]);

    const other = tempDir("vel-q-other-");
    const moved = await fx.app.inject({ method: "PUT", url: "/api/workspace", payload: { path: other } });
    expect(moved.json()).toMatchObject({ contextWindow: null, askContext: true });
    rememberWorkspace(fx.home, other);
    expect(projectContext(fx.home, fx.workspace)).toBe(1_000_000);
  });

  it("is not asked for a folder that was already worked in", async () => {
    process.env.HARNESS_ASK_FIRST = "1";
    const fx = start([[{ type: "text", chunks: ["ok"] }, { type: "finish", reason: "stop" }]]);
    const id = await session(fx);
    await fx.app.inject({ method: "POST", url: `/api/sessions/${id}/messages`, payload: { content: "hello" } });
    await expect.poll(async () => (await view(fx)).askContext, { timeout: 5_000 }).toBe(false);
  });
});
