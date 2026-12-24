/**
 * An MCP worker (Freebuff's way in): Harness-Studio's real stdio bridge, driven the way an agent's MCP
 * client would, takes a routed task and its answer becomes the session's reply. Only the agent
 * itself is a stand-in.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { makeTestApp, waitFor } from "./helpers.js";

const app = makeTestApp();
// Agents on this machine are not part of this test: only the MCP worker is.
(app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
// Agents on this machine are not part of this test: only the MCP worker is.
(app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
// A worker does the task itself: it runs only with direct file access (snapshot before, diff after).
app.ctx.routerSettings.setDirectAccess("freebuff", true);
let bridge: ChildProcessWithoutNullStreams | null = null;
afterAll(async () => {
  bridge?.kill();
  await app.app.close();
});

/** A minimal MCP client over the bridge's stdio: one JSON-RPC message per line. */
function client(port: number) {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "mcp-bridge.js");
  bridge = spawn(process.execPath, [script, "--port", String(port)], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (v: unknown) => void>();
  readline.createInterface({ input: bridge.stdout }).on("line", (line) => {
    const msg = JSON.parse(line) as { id?: number; result?: unknown };
    if (msg.id !== undefined) pending.get(msg.id)?.(msg.result);
  });
  let id = 0;
  const call = (method: string, params: unknown) =>
    new Promise<unknown>((resolve) => {
      id++;
      pending.set(id, resolve);
      bridge!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
  return { call, text };
}

describe("an MCP worker", () => {
  it("picks up a routed task through the real bridge, and its answer is the reply", async () => {
    await app.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.app.server.address() as { port: number }).port;
    // The worker list: Freebuff, as the bridge sees it asking for work.
    (app.ctx.router as unknown as { hooks: Record<string, unknown> }).hooks.agents = async () => [];
    app.ctx.router.setWorkers({
      list: () => {
        const seen = app.ctx.bridge.lastSeen.get("freebuff");
        return seen === undefined ? [] : [{ id: "freebuff", name: "Freebuff", lastSeen: seen }];
      },
      run: (id, task, signal) => app.ctx.bridge.run(id, "task", task, "", signal),
    });
    app.ctx.modelPool.setBudget({ autoVerify: false });

    const mcp = client(port);
    await mcp.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "freebuff", version: "test" } });
    const tools = (await mcp.call("tools/list", {})) as { tools: Array<{ name: string }> };
    expect(tools.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["harness_get_next_task", "harness_submit_output"]));
    // First poll: nothing yet, but it counts as the worker being connected.
    expect(mcp.text(await mcp.call("tools/call", { name: "harness_get_next_task", arguments: { app_name: "Freebuff", wait_seconds: 0 } }))).toMatch(/No task/);

    const created = await app.app.inject({ method: "POST", url: "/api/sessions", payload: { workspacePath: app.workspace, providerId: "router", modelId: "auto", mode: "acceptEdits" } });
    const sid = created.json<{ id: string }>().id;
    await app.app.inject({ method: "POST", url: "/api/sessions/" + sid + "/messages", payload: { content: "implement a function that parses CSV lines" } });

    // The worker's next poll gets the task, does it, and hands back the result.
    const got = mcp.text(await mcp.call("tools/call", { name: "harness_get_next_task", arguments: { app_name: "Freebuff" } }));
    expect(got).toMatch(/implement a function that parses CSV lines/);
    const taskId = /Task (task_\w+)/.exec(got)?.[1];
    expect(taskId).toBeDefined();
    const ack = mcp.text(await mcp.call("tools/call", { name: "harness_submit_output", arguments: { app_name: "Freebuff", task_id: taskId, output: "parseCsv() written to csv.ts", sub_model: "MiMo v2.6 Flash Fast" } }));
    expect(ack).toMatch(/has your result/);

    const detail = await waitFor(
      async () => (await app.app.inject({ method: "GET", url: "/api/sessions/" + sid })).json<{ busy: boolean; messages: Array<{ role: string; blocks: Array<{ kind: string; text?: string }> }> }>(),
      (d) => !d.busy && JSON.stringify(d.messages).includes("parseCsv()"),
      15_000,
      "reply",
    );
    expect(JSON.stringify(detail.messages)).toContain("parseCsv() written to csv.ts");
    const routed = (await app.app.inject({ method: "GET", url: "/api/router/cli" })).json<{ decisions: Array<{ picked: string | null }> }>();
    expect(routed.decisions[0]?.picked).toBe("freebuff/worker");
  }, 60_000);
});
