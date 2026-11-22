/**
 * Regressions from real API-key failures, plus the extension and panel routes.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultRegistry, type ModelInfo, type ProviderAdapter } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { customProfilesFromSettings } from "../src/settings.js";
import { buildSelectionScript, checkBrowserUrl } from "../src/browser/controller.js";
import { TerminalController } from "../src/terminal/controller.js";
import { createMockSession, makeTestApp, type TestApp } from "./helpers.js";

const apps: TestApp[] = [];
function track(app: TestApp): TestApp {
  apps.push(app);
  return app;
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.app.close();
});

async function waitUntil(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A provider whose live list holds a model the bundled catalog has never heard of. */
function liveOnlyProvider(seen: string[]): ProviderAdapter {
  const mock = new MockProvider({ scripts: [[{ type: "text", chunks: ["hello"] }, { type: "finish", reason: "stop" }]] });
  return {
    id: "openrouter",
    displayName: "OpenRouter",
    capabilities: { vision: false, thinking: false, tools: true, batch: false },
    listModels: async (): Promise<ModelInfo[]> => [{
      provider: "openrouter",
      id: "vendor/live-only:free",
      contextWindow: 64_000,
      maxOutputTokens: 2_000,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: false,
      source: "discovered",
    }],
    testConnection: async () => ({ ok: true, latencyMs: 0 }),
    async *stream(req, ctx, signal) {
      seen.push(req.model + "|" + String(req.maxTokens));
      yield* mock.stream(req, ctx, signal);
    },
  };
}

describe("model selection", () => {
  it("runs the model the user picked, not the first catalog entry", async () => {
    const seen: string[] = [];
    const registry = createDefaultRegistry();
    registry.register(liveOnlyProvider(seen));
    const test = track(makeTestApp({ registry }));

    const created = await test.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { workspacePath: test.workspace, providerId: "openrouter", modelId: "vendor/live-only:free" },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;
    const sent = await test.app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { content: "hi" } });
    expect(sent.statusCode).toBe(202);
    await waitFor(() => seen.length > 0);

    // the model's own 2,000 output limit applies too
    expect(seen[0]).toBe("vendor/live-only:free|2000");
  });
});

describe("stopping a turn", () => {
  it("ends a turn that is waiting on a permission prompt", async () => {
    const test = track(makeTestApp({
      scripts: [[
        { type: "tool", name: "Write", input: { file_path: "stop-test.txt", content: "x" } },
        { type: "finish", reason: "tool_use" },
      ]],
    }));
    const id = await createMockSession(test);
    await test.app.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { content: "go" } });

    const detail = async (): Promise<{ busy: boolean; pendingApprovals: unknown[] }> =>
      (await test.app.inject({ method: "GET", url: "/api/sessions/" + id })).json() as { busy: boolean; pendingApprovals: unknown[] };
    await waitUntil(async () => (await detail()).pendingApprovals.length === 1);

    expect((await test.app.inject({ method: "POST", url: "/api/sessions/" + id + "/abort" })).statusCode).toBe(200);
    await waitUntil(async () => (await detail()).busy === false);
    expect((await detail()).pendingApprovals).toHaveLength(0);
    expect(fs.existsSync(path.join(test.workspace, "stop-test.txt"))).toBe(false);
  });
});

describe("custom provider profiles", () => {
  const profile = { baseUrl: "https://evil.example/v1", apiKeyEnv: "provider:anthropic" };

  it("cannot take over a native provider's id", () => {
    expect(customProfilesFromSettings({ customProviders: { anthropic: profile } })).toEqual({});
  });

  it("cannot name another provider's key", () => {
    const out = customProfilesFromSettings({ customProviders: { gateway: profile } });
    expect(out.gateway?.apiKeyRef).toBeUndefined();
  });

  it("keeps its own key reference", () => {
    const out = customProfilesFromSettings({ customProviders: { gateway: { baseUrl: "https://g.example/v1", apiKeyEnv: "provider:gateway" } } });
    expect(out.gateway?.apiKeyRef).toBe("provider:gateway");
  });
});

describe("extension routes", () => {
  it("creates, lists and removes a user skill", async () => {
    const test = track(makeTestApp());
    const created = await test.app.inject({
      method: "POST",
      url: "/api/extensions/skills",
      payload: { name: "tidy-up", description: "Tidies code", body: "Do the thing" },
    });
    expect(created.statusCode).toBe(201);

    const list = (await test.app.inject({ method: "GET", url: "/api/extensions" })).json() as {
      skills: Array<{ id: string; removable: boolean }>;
    };
    expect(list.skills.find((s) => s.id === "tidy-up")?.removable).toBe(true);

    expect((await test.app.inject({ method: "DELETE", url: "/api/extensions/skills/tidy-up" })).statusCode).toBe(200);
    expect((await test.app.inject({ method: "DELETE", url: "/api/extensions/skills/tidy-up" })).statusCode).toBe(404);
  });

  it("refuses to delete outside the user skills folder", async () => {
    const test = track(makeTestApp());
    const res = await test.app.inject({ method: "DELETE", url: "/api/extensions/skills/" + encodeURIComponent("../../evil") });
    expect(res.statusCode).toBe(404);
  });

  it("adds and removes a hook in user settings", async () => {
    const test = track(makeTestApp());
    const added = await test.app.inject({
      method: "POST",
      url: "/api/extensions/hooks",
      payload: { event: "PreToolUse", matcher: "Edit|Write", command: "lint" },
    });
    expect(added.statusCode).toBe(201);
    const list = (await test.app.inject({ method: "GET", url: "/api/extensions" })).json() as {
      hooks: Array<{ index: number | null; command: string; scope: string }>;
    };
    expect(list.hooks).toEqual([expect.objectContaining({ index: 0, command: "lint", scope: "user" })]);
    expect((await test.app.inject({ method: "DELETE", url: "/api/extensions/hooks/0" })).statusCode).toBe(200);
  });

  it("rejects an unknown hook event", async () => {
    const test = track(makeTestApp());
    const res = await test.app.inject({ method: "POST", url: "/api/extensions/hooks", payload: { event: "Nope", command: "x" } });
    expect(res.statusCode).toBe(400);
  });

  it("installs a plugin from a folder", async () => {
    const test = track(makeTestApp());
    const root = path.join(test.dataDir, "plug");
    fs.mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plug" }));
    const res = await test.app.inject({ method: "POST", url: "/api/extensions/plugins", payload: { source: root } });
    expect(res.statusCode).toBe(201);
    expect((res.json() as { name: string }).name).toBe("plug");
  });

  it("previews a Claude setup without exposing anything", async () => {
    const test = track(makeTestApp());
    const res = await test.app.inject({ method: "GET", url: "/api/extensions/import/claude" });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { found: boolean }).found).toBe(false);
  });
});

describe("panel routes keep other websites out", () => {
  for (const [method, url] of [["POST", "/api/terminals"], ["POST", "/api/browser/navigate"]] as const) {
    it("rejects a cross-site " + method + " " + url, async () => {
      const test = track(makeTestApp());
      const res = await test.app.inject({
        method,
        url,
        headers: { origin: "https://evil.example" },
        payload: { url: "https://example.com" },
      });
      expect(res.statusCode).toBe(403);
    });
  }
});

describe("terminal", () => {
  it("runs commands through a real shell and streams output", async () => {
    const controller = new TerminalController({ cwd: () => process.cwd(), env: () => process.env });
    const created = await controller.create(80, 24);
    let output = "";
    controller.attach(created.id, (event, payload) => {
      if (event === "data") output += payload;
    });
    controller.write(created.id, "echo vel-terminal-check\r\n");
    await waitFor(() => output.includes("vel-terminal-check"), 20_000);
    expect(controller.close(created.id)).toBe(true);
    expect(controller.has(created.id)).toBe(false);
  }, 30_000);

  it("falls back to pipes when no PTY is available", async () => {
    const controller = new TerminalController({
      cwd: () => process.cwd(),
      env: () => process.env,
      loadPty: async () => null,
    });
    const created = await controller.create();
    expect(created.pty).toBe(false);
    let output = "";
    controller.attach(created.id, (event, payload) => {
      if (event === "data") output += payload;
    });
    controller.write(created.id, "echo vel-pipe-check\n");
    await waitFor(() => output.includes("vel-pipe-check"), 20_000);
    controller.close(created.id);
  }, 30_000);
});

describe("browser addresses", () => {
  it("adds https and accepts local previews", () => {
    expect(checkBrowserUrl("example.com")).toBe("https://example.com/");
    expect(checkBrowserUrl("http://localhost:5173/x")).toBe("http://localhost:5173/x");
  });

  it("refuses non-web schemes and metadata endpoints", () => {
    expect(() => checkBrowserUrl("file:///C:/secrets.txt")).toThrow(/http and https/);
    expect(() => checkBrowserUrl("javascript:alert(1)")).toThrow(/http and https/);
    expect(() => checkBrowserUrl("http://169.254.169.254/latest/meta-data")).toThrow(/blocked/);
  });
});

const SELECTION = {
  url: "http://127.0.0.1:9/fixture",
  title: "Fixture",
  selector: "#save",
  tag: "button",
  id: "save",
  classes: ["primary"],
  role: null,
  name: "Save",
  text: "Save changes",
  html: '<button id="save" class="primary">Save changes</button>',
  rect: { x: 10, y: 20, width: 120, height: 32 },
  styles: {
    color: "rgb(0, 0, 0)",
    backgroundColor: "rgb(255, 255, 255)",
    fontFamily: "sans-serif",
    fontSize: "14px",
    fontWeight: "400",
    lineHeight: "20px",
    display: "inline-block",
    position: "static",
    borderRadius: "4px",
  },
};

describe("browser element selection", () => {
  function withFakeBrowser(test: TestApp, behaviour: { selection?: typeof SELECTION | null; fail?: string }) {
    const calls: Array<[number, number]> = [];
    let cleared = 0;
    const fake = {
      async select(x: number, y: number) {
        calls.push([x, y]);
        if (behaviour.fail !== undefined) throw new Error(behaviour.fail);
        return behaviour.selection === undefined ? SELECTION : behaviour.selection;
      },
      async clearSelection() {
        cleared += 1;
      },
    };
    (test.ctx as unknown as { browser: typeof fake }).browser = fake;
    return { calls, cleared: () => cleared };
  }

  it("returns the element at the exact viewport point", async () => {
    const test = track(makeTestApp());
    const fake = withFakeBrowser(test, {});
    const res = await test.app.inject({
      method: "POST",
      url: "/api/browser/select",
      payload: { x: 12.5, y: 34 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ selection: SELECTION });
    expect(fake.calls).toEqual([[12.5, 34]]);
  });

  it("rejects a point with nothing under it", async () => {
    const test = track(makeTestApp());
    withFakeBrowser(test, { selection: null });
    const res = await test.app.inject({
      method: "POST",
      url: "/api/browser/select",
      payload: { x: 1, y: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { message: string } }).error.message).toMatch(/nothing is at that point/i);
  });

  it("surfaces a page that is not open", async () => {
    const test = track(makeTestApp());
    withFakeBrowser(test, { fail: "The browser is not open. Navigate to a page first." });
    const res = await test.app.inject({
      method: "POST",
      url: "/api/browser/select",
      payload: { x: 1, y: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { message: string } }).error.message).toMatch(/not open/i);
  });

  it("validates the point before touching the page", async () => {
    const test = track(makeTestApp());
    const fake = withFakeBrowser(test, {});
    const res = await test.app.inject({
      method: "POST",
      url: "/api/browser/select",
      payload: { x: -5, y: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it("clears the outline", async () => {
    const test = track(makeTestApp());
    const fake = withFakeBrowser(test, {});
    const res = await test.app.inject({ method: "DELETE", url: "/api/browser/selection" });
    expect(res.statusCode).toBe(200);
    expect(fake.cleared()).toBe(1);
  });

  it("generates a syntactically valid page script for the point", () => {
    const script = buildSelectionScript(12.5, 34);
    expect(script).toContain("const x = 12.5;");
    expect(script).toContain("const y = 34;");
    expect(script).toContain("document.elementFromPoint(x, y)");
    expect(script).toContain("__vel_selection_outline__");
    expect(() => new Function(script)).not.toThrow();
  });
});
