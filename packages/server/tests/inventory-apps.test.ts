/**
 * Per-app discovery, the optional OpenClaw Gateway source, and router candidates built from the inventory.
 * A fake home in a temp folder with planted fake secrets, a fake command runner (nothing is spawned) and fake router state.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import type { FoundCliAgent } from "../src/agents.js";
import { aliasesFromHelp, allowed } from "../src/inventory/apps.js";
import { buildCandidates, effortFromHelp, InventoryService, scanInventory, toWireCandidates, type InventoryOptions } from "../src/inventory/index.js";
import { routePolicy } from "../src/openclaw/policy.js";
import { registerInventoryRoutes } from "../src/routes/inventory.js";

const PLANTED = ["sk-PLANTEDOPENAIKEY1234567890", "ghp_PLANTEDGITHUBTOKEN1234567890", "planted-bearer-secret-value-0001"];
const roots: string[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

const CLAUDE_HELP = `Usage: claude [options]
  --effort <level>        Effort level for the current session (low, medium, high, xhigh, max)
  --model <model>         Model for the current session. Provide an alias for the latest model (e.g. 'sonnet' or 'opus') or a model's full name (e.g. 'claude-sonnet-4-6')
`;

function fakeHome(): { home: string; env: NodeJS.ProcessEnv } {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "thevel-apps-")), "home");
  roots.push(path.dirname(home));
  put(path.join(home, ".codex", "config.toml"), `model = "gpt-5"\nmodel_provider = "openai"\nmodel_reasoning_effort = "medium"\napi_key = "${PLANTED[0]}"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\n`);
  put(path.join(home, ".codex", "models_cache.json"), JSON.stringify({ etag: "x", models: [
    { slug: "gpt-5", display_name: "GPT-5", visibility: "list", context_window: 400000, supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] },
    { slug: "hidden-one", visibility: "hide", supported_reasoning_levels: [] },
    { slug: "liquid/lfm", visibility: "list", supported_reasoning_levels: [] },
  ] }));
  put(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", effortLevel: "high", env: { ANTHROPIC_AUTH_TOKEN: PLANTED[1], ANTHROPIC_MODEL: "claude-sonnet-4-6", CLAUDE_CODE_USE_BEDROCK: "1" } }));
  put(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ model: "anthropic/claude-sonnet-4", provider: { openrouter: { options: { apiKey: PLANTED[2] }, models: { "x/y": { variants: { low: {}, high: {} } } } } } }));
  return { home, env: {} };
}

const installedApps = [
  { id: "claude-code", name: "Claude Code", path: "/bin/claude" },
  { id: "opencode", name: "OpenCode", path: "/bin/opencode" },
  { id: "codex", name: "Codex", path: "/bin/codex" },
  { id: "mystery-agent", name: "Mystery", path: "/bin/mystery" },
];

function runner() {
  const calls: string[] = [];
  const appExec: NonNullable<InventoryOptions["appExec"]> = async (file, args) => {
    calls.push(path.basename(file) + " " + args.join(" "));
    const name = path.basename(file);
    if (args[0] === "--version") return name + " 1.2.3\n";
    if (name === "claude" && args[0] === "--help") return CLAUDE_HELP;
    if (name === "opencode" && args[0] === "models") return "anthropic/claude-sonnet-4\nopenai/gpt-5\nopenrouter/x/y\nnot a model line\n";
    if (name === "mystery" && args[0] === "--help") return "  --reasoning-effort LEVEL   how hard to think [choices: minimal, deep]\n";
    return null;
  };
  return { calls, appExec };
}

describe("per-app discovery", () => {
  it("reads providers, models and effort levels from each app's own listing, help and config", async () => {
    const { home, env } = fakeHome();
    const { calls, appExec } = runner();
    const r = await scanInventory({ home, env, skip: ["runtimes", "disk", "machine", "configs"], installedApps, appExec, fetch: async () => { throw new Error("no network"); } });
    const by = Object.fromEntries(r.apps.map((a) => [a.appId, a]));

    const claude = by["claude-code"]!;
    expect(claude.installed).toBe(true);
    expect(claude.version).toBe("1.2.3");
    expect(claude.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(claude.effortSource).toBe("cli-help");
    expect(claude.defaultEffort).toBe("high");
    expect(claude.models.map((m) => m.id)).toEqual(expect.arrayContaining(["sonnet", "opus", "claude-sonnet-4-6"]));
    expect(claude.providers).toEqual(expect.arrayContaining(["anthropic", "amazon-bedrock"]));

    const oc = by["opencode"]!;
    expect(oc.providers).toEqual(expect.arrayContaining(["anthropic", "openai", "openrouter"]));
    expect(oc.models.filter((m) => m.source === "cli").map((m) => m.id)).toEqual(["anthropic/claude-sonnet-4", "openai/gpt-5", "openrouter/x/y"]);
    expect(oc.effortLevels.sort()).toEqual(["high", "low"]);
    expect(oc.effortSource).toBe("config");

    const cx = by["codex"]!;
    expect(cx.effortSource).toBe("cache");
    expect(cx.effortLevels).toEqual(["low", "medium", "high"]);
    expect(cx.defaultModel).toBe("gpt-5");
    expect(cx.defaultEffort).toBe("medium");
    expect(cx.models.map((m) => m.id)).toEqual(expect.arrayContaining(["gpt-5", "liquid/lfm"]));
    expect(cx.models.map((m) => m.id)).not.toContain("hidden-one");
    expect(cx.providers).toEqual(expect.arrayContaining(["openai", "local", "liquid"]));
    expect(cx.models.find((m) => m.id === "gpt-5")?.efforts).toEqual(["low", "medium", "high"]);

    // An app the module has no reader for still gets its help read for an effort option.
    expect(by["mystery-agent"]!.effortLevels).toEqual(["minimal", "deep"]);

    // Only help, version and the opencode listing were ever run.
    expect(calls.every((c) => /^\S+ (--version|--help|models)$/.test(c))).toBe(true);
    expect(calls).toContain("opencode models");
    expect(calls).not.toContain("claude models");
  });

  it("never lets a planted credential reach the report", async () => {
    const { home, env } = fakeHome();
    const r = await scanInventory({ home, env, skip: ["runtimes", "disk", "machine"], installedApps, appExec: runner().appExec });
    const text = JSON.stringify(r);
    for (const secret of PLANTED) expect(text).not.toContain(secret);
  });

  it("keeps the apps that finished when one slow agent runs past the scan limit", async () => {
    const { home, env } = fakeHome();
    const apps = [{ id: "fast-tool", name: "Fast", path: "/bin/fast" }, { id: "slow-tool", name: "Slow", path: "/bin/slow" }];
    const appExec = async (file: string, args: string[]): Promise<string | null> => {
      if (file === "/bin/slow") return new Promise(() => undefined); // never answers
      return args[0] === "--version" ? "fast 4.5.6" : "Usage: fast\n  --effort <low|high>   how hard to think";
    };
    const r = await scanInventory({ home, env, skip: ["runtimes", "disk", "machine", "configs"], installedApps: apps, appExec, scanDeadlineMs: 400 });
    const fast = r.apps.find((a) => a.appId === "fast-tool");
    expect(fast?.version).toBe("4.5.6");
    expect(fast?.effortLevels).toEqual(["low", "high"]);
    expect(r.apps.some((a) => a.appId === "slow-tool")).toBe(false);
    expect(r.warnings.join(" ")).toMatch(/stopped at its/);
  });

  it("runs --version and --help of one app side by side, so a slow start is paid once", async () => {
    const { home, env } = fakeHome();
    const log: Array<{ args: string; at: number }> = [];
    const t0 = Date.now();
    const appExec = async (_file: string, args: string[]): Promise<string | null> => {
      log.push({ args: args.join(" "), at: Date.now() - t0 });
      await new Promise((r) => setTimeout(r, 300));
      return args[0] === "--version" ? "slow 1.0.0" : "Usage: slow";
    };
    await scanInventory({ home, env, skip: ["runtimes", "disk", "machine", "configs"], installedApps: [{ id: "slow-tool", name: "Slow", path: "/bin/slow" }], appExec });
    expect(log.map((l) => l.args).sort()).toEqual(["--help", "--version"]);
    expect(Math.abs(log[0]!.at - log[1]!.at)).toBeLessThan(200); // both started before either finished
  });

  it("reads effort levels from an option's own entry, never from the usage summary (real aider and Hermes help)", () => {
    // aider 0.86: the usage summary lists --reasoning-effort next to other options' {choices}; the option itself takes free text.
    const aider = [
      "usage: aider [-h] [--model MODEL] [--map-refresh {auto,always,files,manual}]",
      "             [--reasoning-effort REASONING_EFFORT]",
      "             [--thinking-tokens THINKING_TOKENS]",
      "",
      "options:",
      "  --reasoning-effort REASONING_EFFORT",
      "                        Set the reasoning_effort API parameter (default: not",
      "                        set) [env var: AIDER_REASONING_EFFORT]",
      "  --thinking-tokens THINKING_TOKENS",
      "                        Set the thinking token budget for models that support",
    ].join("\n");
    expect(effortFromHelp(aider)).toEqual([]);
    // Hermes 0.23: subcommands {tasks,links,comments} in the usage summary; the levels are written as a sentence.
    const hermes = [
      "usage: hermes [-h] [--version] [--reasoning LEVEL] [-t TOOLSETS] {tasks,links,comments} ...",
      "",
      "options:",
      "  --reasoning LEVEL     Reasoning effort for this invocation: none, minimal,",
      "                        low, medium, high, xhigh, max, or ultra. Overrides",
      "                        agent.reasoning_effort in config.yaml for this run",
      "                        only; the persistent level lives there.",
      "  -t, --toolsets TOOLSETS",
    ].join("\n");
    expect(effortFromHelp(hermes)).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
    // The forms that already worked still do.
    expect(effortFromHelp("  --effort <level>   Effort level for the current session (low, medium, high, xhigh, max)")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("never runs more than five agent commands at once", async () => {
    const { home, env } = fakeHome();
    const installed = Array.from({ length: 12 }, (_, i) => ({ id: "tool-" + i, name: "Tool " + i, path: "/bin/tool" + i }));
    let active = 0;
    let peak = 0;
    const appExec = async (_file: string, args: string[]): Promise<string | null> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 40));
      active--;
      return args[0] === "--version" ? "1.0.0" : "Usage";
    };
    const r = await scanInventory({ home, env, skip: ["runtimes", "disk", "machine", "configs"], installedApps: installed, appExec });
    expect(r.apps.filter((a) => a.installed)).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
  });

  it("serves a stale report at once and refreshes it in the background", async () => {
    const { home, env } = fakeHome();
    let scans = 0;
    let now = 1_000_000;
    const svc = new InventoryService(() => { scans++; return { home, env, skip: ["runtimes", "disk", "machine", "configs", "apps"], now: () => now }; }, 60_000, () => now);
    const first = await svc.get();
    expect(scans).toBe(1);
    expect(await svc.get()).toBe(first); // fresh: no scan
    expect(scans).toBe(1);
    now += 120_000; // stale
    const stale = await svc.get();
    expect(stale).toBe(first); // returned at once, not waited for
    await new Promise((r) => setTimeout(r, 200));
    expect(scans).toBe(2); // the refresh ran in the background
    expect(svc.peek()).not.toBe(first);
  });

  it("runs nothing when no installed apps are given, and still reads a config-only app", async () => {
    const { home, env } = fakeHome();
    let ran = 0;
    const r = await scanInventory({ home, env, skip: ["runtimes", "disk", "machine", "configs"], appExec: async () => { ran++; return null; } });
    expect(ran).toBe(0);
    const codex = r.apps.find((a) => a.appId === "codex")!;
    expect(codex.installed).toBe(false);
    expect(codex.warnings.join(" ")).toMatch(/not found on PATH/);
    expect(codex.effortSource).toBe("cache");
  });

  it("uses a documented effort list for Codex only when nothing read named one", async () => {
    const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "thevel-apps-")), "home");
    roots.push(path.dirname(home));
    fs.mkdirSync(home, { recursive: true });
    const r = await scanInventory({ home, env: {}, skip: ["runtimes", "disk", "machine", "configs"], installedApps: [{ id: "codex", name: "Codex", path: "/bin/codex" }], appExec: async () => null });
    const cx = r.apps.find((a) => a.appId === "codex")!;
    expect(cx.effortSource).toBe("documented");
    expect(cx.warnings.some((w) => /gave no output/.test(w))).toBe(true);
  });

  it("parses effort choices and aliases from help text, and keeps the command allow-list tight", () => {
    expect(effortFromHelp(CLAUDE_HELP)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortFromHelp("--reasoning-effort {low,high}")).toEqual(["low", "high"]);
    expect(effortFromHelp("--effort <low|medium|high>")).toEqual(["low", "medium", "high"]);
    const wrapped = "  --effort <level>        Effort level for the current session\n                          (low, medium, high, xhigh, max)\n  --environment <id>   x\n  --model <model>   Model. Provide\n   an alias for the latest model (e.g.\n   'fable', 'opus', or 'sonnet') or a model's full name (e.g. 'claude-x-1')\n";
    expect(effortFromHelp(wrapped)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(aliasesFromHelp(wrapped)).toEqual(["fable", "opus", "sonnet"]);
    expect(effortFromHelp("--effort N  how much (default 3)")).toEqual([]);
    expect(aliasesFromHelp(CLAUDE_HELP)).toEqual(["sonnet", "opus"]);
    expect(allowed("opencode", ["models"])).toBe(true);
    expect(allowed("codex", ["models"])).toBe(false);
    expect(allowed("codex", ["login", "status"])).toBe(false);
    expect(allowed("codex", ["exec", "hi"])).toBe(false);
  });
});

describe("OpenClaw Gateway source", () => {
  const base = async (extra: InventoryOptions) => scanInventory({ home: fakeHome().home, env: {}, skip: ["runtimes", "disk", "machine", "configs", "apps"], ...extra });

  it("is absent from the report when no Gateway is configured", async () => {
    const r = await base({});
    expect("openclaw" in r).toBe(false);
  });

  it("lists agent targets from GET /v1/models when a Gateway answers", async () => {
    const r = await base({ gatewayModels: async () => [{ id: "openclaw" }, { id: "openclaw/default" }, { id: "openclaw/coder" }, { id: "openclaw/coder" }] });
    expect(r.openclaw?.reachable).toBe(true);
    expect(r.openclaw?.targets).toEqual([
      { id: "openclaw", kind: "gateway", agentId: null },
      { id: "openclaw/default", kind: "default", agentId: null },
      { id: "openclaw/coder", kind: "agent", agentId: "coder" },
    ]);
  });

  it("reports an unreachable Gateway without failing the scan or leaking a token", async () => {
    const r = await base({ gatewayModels: async () => { throw new Error("Could not reach OpenClaw: refused sk-PLANTEDOPENAIKEY1234567890"); } });
    expect(r.openclaw?.reachable).toBe(false);
    expect(r.openclaw?.targets).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(PLANTED[0]);
  });
});

describe("router candidates from the inventory", () => {
  const NOW = Date.UTC(2026, 10, 16, 12, 0, 0);
  const agent = (id: string, o: Partial<FoundCliAgent> = {}): FoundCliAgent => ({ id, name: id.toUpperCase(), path: "/bin/" + id, acp: false, ready: true, ...o });
  const deps = {
    now: () => NOW,
    installed: async () => [agent("claude-code", { acp: true }), agent("codex"), agent("gemini-cli"), agent("freebuff", { ready: false })],
    resting: () => [{ key: "gemini-cli/*", until: NOW + 90 * 60_000, reason: "allowance used up", state: "QUOTA_EXHAUSTED" }],
    windowState: (id: string) => (id === "codex" ? { minutes: 60, kind: "fixed-from-first-prompt" as const, startedAt: NOW - 10 * 60_000, confidence: "provider" as const } : id === "claude-code" ? { minutes: null, kind: "rolling" as const, startedAt: null, confidence: "unknown" as const } : undefined),
    poolAgents: () => [{ agentId: "claude-code", name: "Claude Code" }, { agentId: "codex", name: "Codex" }, { agentId: "gemini-cli", name: "Gemini CLI" }],
    poolModels: (id: string) => (id === "claude-code" ? [{ modelId: "haiku", tier: "fast" as const }, { modelId: "opus", tier: "strong" as const }] : id === "codex" ? [{ modelId: "gpt-5", tier: "balanced" as const }] : id === "gemini-cli" ? [{ modelId: "flash", tier: "fast" as const }] : []),
  };

  it("reads state, via, tier and win from the router, the pool and the window scheduler", async () => {
    const { home, env } = fakeHome();
    const report = await scanInventory({ home, env, skip: ["runtimes", "disk", "machine", "configs"], installedApps, appExec: runner().appExec });
    const cs = await buildCandidates(report, deps);
    const by = Object.fromEntries(cs.map((c) => [c.app, c]));

    expect(by["claude-code"]).toMatchObject({ state: "connected", via: "cli_acp", tier: "strong", routable: true, effortLevels: ["low", "medium", "high", "xhigh", "max"] });
    expect(by["claude-code"]!.win).toBeUndefined(); // a window of unknown length is never read as unlimited
    expect(by["codex"]).toMatchObject({ state: "connected", via: "cli_headless", tier: "balanced", win: 50, routable: true });
    expect(by["gemini-cli"]).toMatchObject({ state: "quota_exhausted", rest: true, rest_min: 90, routable: false });
    expect(by["freebuff"]).toMatchObject({ state: "no_way_in", via: null, routable: false });
  });

  it("marks a used-up window as win 0, and the wire list feeds the routing policy", async () => {
    const report = await scanInventory({ home: fakeHome().home, env: {}, skip: ["runtimes", "disk", "machine", "configs", "apps"] });
    const used = { ...deps, windowState: (id: string) => (id === "codex" ? { minutes: 30, kind: "fixed-from-first-prompt" as const, startedAt: NOW - 40 * 60_000, confidence: "provider" as const, usedUp: true } : undefined) };
    const cs = await buildCandidates(report, used);
    expect(cs.find((c) => c.app === "codex")!.win).toBe(0);
    const wire = toWireCandidates(cs);
    expect(wire.map((w) => w.app)).toEqual(["claude-code", "codex"]);
    const decision = routePolicy({ intent: "bug_fix", level: "hard" }, wire, {}, null, false);
    expect(decision.ranking.map((r) => r.app)).toEqual(["claude-code"]); // codex's window is used up, gemini rests
  });

  it("includes running local runtimes and reachable Gateway targets, never an unreachable one", async () => {
    const base = await scanInventory({ home: fakeHome().home, env: {}, skip: ["runtimes", "disk", "machine", "configs", "apps"] });
    const withRuntime = { ...base, runtimes: [{ id: "ollama", name: "Ollama", url: "http://127.0.0.1:11434", running: true, modelCount: 1 }], models: [{ source: "local-runtime", owner: "ollama", access: "ready", purpose: "chat", modelId: "qwen2.5-coder:7b", name: "qwen2.5-coder:7b" } as never] };
    const up = await buildCandidates({ ...withRuntime, openclaw: { source: "openclaw-gateway", reachable: true, targets: [{ id: "openclaw/default", kind: "default", agentId: null }] } }, deps);
    expect(up.find((c) => c.app === "ollama")).toMatchObject({ via: "local_http", local: true, paid: false, state: "connected", routable: true });
    expect(up.find((c) => c.app === "openclaw/default")).toMatchObject({ via: "gateway", source: "openclaw-gateway", routable: false });
    const down = await buildCandidates({ ...withRuntime, openclaw: { source: "openclaw-gateway", reachable: false, targets: [] } }, deps);
    expect(down.some((c) => c.source === "openclaw-gateway")).toBe(false);
  });

  it("serves GET /api/inventory/candidates and merges the Gateway only when it is enabled", async () => {
    const { home } = fakeHome();
    const mkCtx = (enabled: boolean) => ({
      modelPool: { view: () => ({ models: [], agents: [] }) },
      router: { ...deps, now: undefined, installed: deps.installed, resting: deps.resting, windowState: deps.windowState, poolAgents: deps.poolAgents, poolModels: deps.poolModels },
      openclaw: { settings: () => ({ enabled, useProvider: enabled }), client: () => ({ models: async () => [{ id: "openclaw/default" }] }) },
    });
    for (const enabled of [false, true]) {
      const app = Fastify();
      registerInventoryRoutes(app, mkCtx(enabled), () => ({ home, env: {}, skip: ["runtimes", "disk", "machine", "configs", "apps"], now: () => NOW }));
      const inv = (await app.inject({ url: "/api/inventory" })).json() as { openclaw?: { targets: unknown[] } };
      expect("openclaw" in inv).toBe(enabled);
      const res = (await app.inject({ url: "/api/inventory/candidates" })).json() as { candidates: Array<{ app: string; state: string }>; wire: Array<{ app: string }> };
      expect(res.candidates.find((c) => c.app === "gemini-cli")!.state).toBe("quota_exhausted");
      expect(res.wire.map((w) => w.app)).toEqual(["claude-code", "codex"]);
      expect(res.candidates.some((c) => c.app === "openclaw/default")).toBe(enabled);
      await app.close();
    }
  });
});
