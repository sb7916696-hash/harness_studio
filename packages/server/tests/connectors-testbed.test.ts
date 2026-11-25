/**
 * Class: local live (fake CLIs as real child processes, a real local Chromium on a port above 4900, real Notepad
 * through an injected UIA driver). Proves the generic connector layer picks the right mechanism with NO per-app code.
 * Writes the coverage matrix to <tmp>/connectors-matrix.json.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { connectCli, discoverCli, planCli, planDesktop, probeCli, probeDesktop, realDeps, deriveEndpointInjection, runPlan, newProfile, type ConnectorDeps, type UiaSniffDriver } from "../src/connectors/index.js";
import { killTreeSync, realPty } from "../src/connectors/deps.js";
import { CASES, PROMPT, TOKEN, fake, startOpenAiMock } from "./fixtures/connectors/testbed.js";

const deps = realDeps();
const isWin = process.platform === "win32";
const ptyOk = await (async () => {
  const p = await realPty(process.execPath, ["-e", "setTimeout(()=>{},300)"]);
  if (p === null) return false;
  p.kill();
  return true;
})();

interface Row {
  id: string;
  label: string;
  mechanismPlanned: string;
  mechanismAnswered: string;
  outcome: string;
  attempts: string;
  ms: number;
  status: "PASS" | "FAIL" | "NOT TESTED";
}
const rows: Row[] = [];

afterAll(() => {
  fs.writeFileSync(path.join(os.tmpdir(), "connectors-matrix.json"), JSON.stringify(rows, null, 2));
  console.log("\nCOVERAGE MATRIX (class: local live)\n" + rows.map((r) => [r.status, r.id.padEnd(28), r.mechanismPlanned.padEnd(20), r.mechanismAnswered.padEnd(20), r.outcome.padEnd(14), String(r.ms).padStart(6) + " ms", r.attempts].join(" | ")).join("\n"));
});

describe("synthetic CLI test bed (generic probes + planner + runner)", () => {
  for (const c of CASES) {
    const skip = (c.windowsOnly === true && !isWin) || (c.needsPty === true && !ptyOk);
    it.skipIf(skip)(c.id + ": " + c.label, { timeout: 120_000 }, async () => {
      const t0 = Date.now();
      const r = await connectCli(c.target, deps, { prompt: PROMPT, expect: TOKEN, timeoutMs: 25_000, ...(c.id === "approval-flag" ? { consentHighRiskApproval: true } : {}) }, null, { timeoutMs: c.timeoutMs ?? 8000 });
      const row: Row = {
        id: c.id,
        label: c.label,
        mechanismPlanned: r.plan.ways[0]?.mechanism ?? (r.plan.tools.length > 0 ? "(tools only: mcp-worker)" : "(none)"),
        mechanismAnswered: r.run.mechanism ?? "-",
        outcome: r.run.outcome,
        attempts: r.run.attempts.map((a) => a.mechanism + ":" + a.outcome).join(" > ") || "-",
        ms: Date.now() - t0,
        status: "FAIL",
      };
      rows.push(row);
      expect(r.plan.ways[0]?.mechanism ?? null).toBe(c.top);
      expect(r.run.outcome).toBe(c.outcome);
      if (c.answeredBy !== undefined) expect(r.run.mechanism).toBe(c.answeredBy);
      row.status = "PASS";
      if (c.id === "mcp-stdio") expect(r.plan.tools[0]?.mechanism).toBe("mcp-worker");
      if (c.id === "acp-advertised-but-broken") expect(r.plan.ways.find((w) => w.mechanism === "acp")?.confirmed).toBe(false);
      if (c.id === "structured-broken-fallback") expect(r.run.attempts[0]?.outcome).toBe("failed");
      if (c.id === "approval-flag") expect(r.run.attempts[0]?.approvalArgs).toContain("--auto-approve");
      if (c.id === "cmd-shim") expect(r.evidence.target.kind).toBe("cmd-shim");
      if (c.id === "login-required") expect(r.profile.blocked?.outcome).toBe("needs-login");
      if (c.id === "payment-required") expect(r.profile.blocked?.outcome).toBe("needs-payment");
    });
  }

  it("a hanging --help is time-boxed and leaves no child process", { timeout: 60_000 }, async () => {
    const pidFile = path.join(os.tmpdir(), "connectors-fake-hang.pids");
    fs.rmSync(pidFile, { force: true });
    const t0 = Date.now();
    const ev = await probeCli(fake("hang"), deps, { timeoutMs: 1200, pty: "never" });
    const took = Date.now() - t0;
    expect(ev.notes.join(" ")).toMatch(/timed out/);
    expect(took).toBeLessThan(6000);
    await new Promise((r) => setTimeout(r, 800));
    const pids = (fs.readFileSync(pidFile, "utf-8").split(/\s+/).filter(Boolean)).map(Number);
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive, "grandchild " + pid + " must be gone").toBe(false);
    }
  });

  it("a profile of an older app version is stale and re-probes; a fresh one is reused", { timeout: 60_000 }, async () => {
    const first = await discoverCli(fake("headless-text"), deps, null, { timeoutMs: 8000 });
    expect(first.reprobed).toBe(true);
    const again = await discoverCli(fake("headless-text"), deps, first.profile, { timeoutMs: 8000 });
    expect(again.staleReason).toBeNull();
    const old = { ...first.profile, appVersion: "0.0.1" };
    const upgraded = await discoverCli(fake("headless-text"), deps, old, { timeoutMs: 8000 });
    expect(upgraded.staleReason).toMatch(/app upgraded/);
  });

  it("failures demote a way and a remembered login block is reported instead of retried", { timeout: 60_000 }, async () => {
    const ev = await probeCli(fake("headless-json"), deps, { timeoutMs: 8000, pty: "never" });
    const prof = newProfile({ command: "x", resolvedPath: ev.target.resolved, appVersion: ev.version, now: 1 });
    const plan0 = planCli(ev, prof);
    const first = plan0.ways[0]!;
    const prof2 = { ...prof, failures: { [first.id]: 2 } };
    expect(planCli(ev, prof2).ways[0]!.id).not.toBe(first.id);
    const blocked = { ...prof, blocked: { outcome: "needs-login" as const, at: 1 } };
    expect(planCli(ev, blocked).status).toBe("needs-login");
  });

  it("a CLI with no OpenAI endpoint setting fails honestly, then works through injected environment (documented env var)", { timeout: 90_000 }, async () => {
    const mock = await startOpenAiMock();
    try {
      const ev = await probeCli(fake("endpoint-env"), deps, { timeoutMs: 8000, pty: "never" });
      const plain = await runPlan(ev.target, planCli(ev), { prompt: PROMPT, timeoutMs: 20_000 }, deps);
      expect(plain.outcome).toBe("failed");
      const help = [ev.basics?.help ?? "", ...Object.values(ev.basics?.subHelpText ?? {})].join("\n");
      const inj = deriveEndpointInjection({ help, baseUrl: mock.baseUrl, sandboxDir: path.join(os.tmpdir(), "inj-env") });
      expect(inj.via).toBe("env");
      expect(inj.env["FAKEAI_BASE_URL"]).toBe(mock.baseUrl);
      const run = await runPlan(ev.target, planCli(ev), { prompt: PROMPT, expect: "LOCAL-ENDPOINT-ANSWER", timeoutMs: 20_000, env: inj.env }, deps);
      expect(run.outcome).toBe("ok");
      expect(mock.hits()).toBeGreaterThan(0);
    } finally {
      await mock.close();
    }
  });

  it("injection through a config file named by a documented flag", { timeout: 90_000 }, async () => {
    const mock = await startOpenAiMock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inj-cfg-"));
    try {
      const ev = await probeCli(fake("endpoint-config"), deps, { timeoutMs: 8000, pty: "never" });
      const help = [ev.basics?.help ?? "", ...Object.values(ev.basics?.subHelpText ?? {})].join("\n");
      const inj = deriveEndpointInjection({ help, baseUrl: mock.baseUrl, sandboxDir: dir.replace(/\\/g, "/") });
      expect(inj.via).toBe("config");
      for (const f of inj.files) {
        fs.mkdirSync(path.dirname(f.path), { recursive: true });
        fs.writeFileSync(f.path, f.content);
      }
      const run = await runPlan(ev.target, planCli(ev), { prompt: PROMPT, expect: "LOCAL-ENDPOINT-ANSWER", timeoutMs: 20_000, extraArgs: inj.args }, deps);
      expect(run.outcome).toBe("ok");
      expect(mock.hits()).toBeGreaterThan(0);
    } finally {
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Aider-style help: the PROVIDER=KEY variable gets provider=key, and the model is written openai/<name> for --openai-api-base", () => {
    const help = [
      "  --model MODEL         Specify the model [env var:\n                        AIDER_MODEL]",
      "  --show-model-warnings, --no-show-model-warnings\n  --check-update, --no-check-update\n  --analytics, --no-analytics",
      "  --openai-api-key OPENAI_API_KEY\n                        Specify the OpenAI API key [env var:\n                        AIDER_OPENAI_API_KEY]",
      "  --openai-api-base OPENAI_API_BASE\n                        Specify the api base url [env var:\n                        AIDER_OPENAI_API_BASE]",
      "  --api-key PROVIDER=KEY\n                        Set an API key for a provider (eg: --api-key\n                        provider=<key> sets PROVIDER_API_KEY=<key>) [env var:\n                        AIDER_API_KEY]",
    ].join("\n");
    const inj = deriveEndpointInjection({ help, baseUrl: "http://127.0.0.1:1/v1", model: "qwen3.5-4b", sandboxDir: "/tmp/x" });
    expect(inj.via).toBe("flag");
    expect(inj.args).toEqual(["--openai-api-base", "http://127.0.0.1:1/v1", "--model", "openai/qwen3.5-4b", "--no-show-model-warnings", "--no-check-update", "--no-analytics"]);
    expect(inj.env["AIDER_API_KEY"]).toBe("openai=local-harness-key");
    expect(inj.env["AIDER_OPENAI_API_KEY"]).toBe("local-harness-key");
  });

  it("a documented base-URL flag wins; unknown help falls back to conventional variables with low confidence", () => {
    expect(deriveEndpointInjection({ help: "  --api-base <url>  base url\n  --model <m>", baseUrl: "http://127.0.0.1:1/v1", model: "m1", sandboxDir: "/tmp/x" })).toMatchObject({ via: "flag", args: ["--api-base", "http://127.0.0.1:1/v1", "--model", "m1"] });
    const unknown = deriveEndpointInjection({ help: "Usage: tool [options]", baseUrl: "http://127.0.0.1:1/v1", sandboxDir: "/tmp/x" });
    expect(unknown.via).toBe("conventional-env");
    expect(unknown.confidence).toBe("conventional");
  });
});

// ---- desktop ---------------------------------------------------------------------------------------------------

function fakeFsDeps(files: string[], over: Partial<ConnectorDeps> = {}): ConnectorDeps {
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const all = files.map(norm);
  return {
    ...deps,
    fs: {
      exists: (p) => all.includes(norm(p)),
      readFile: () => null,
      readdir: (p) => {
        const d = norm(p).replace(/\/$/, "") + "/";
        const names = new Set<string>();
        for (const f of all) if (f.startsWith(d)) names.add(f.slice(d.length).split("/")[0]!);
        return names.size === 0 ? null : [...names];
      },
      size: () => 1,
    },
    ...over,
  };
}
const noCdp = (): ConnectorDeps["http"] => async () => null;

describe("desktop applicability by signature (mock: injected fs and drivers)", () => {
  const exe = "C:/Apps/Thing/thing.exe";
  const plan = async (files: string[], extra: { windowClass?: string; uia?: UiaSniffDriver } = {}) => {
    const d = fakeFsDeps(files.map((f) => "C:/Apps/Thing/" + f), { http: noCdp() });
    const ev = await probeDesktop({ exePath: exe, ...(extra.windowClass !== undefined ? { windowClass: extra.windowClass } : {}) }, d, { timeoutMs: 500, ...(extra.uia !== undefined ? { uia: extra.uia } : {}) });
    return planDesktop(ev);
  };
  it("Electron: resources/app.asar -> electron-cdp relaunch first", async () => {
    const p = await plan(["thing.exe", "resources/app.asar", "chrome_100_percent.pak"], { windowClass: "Chrome_WidgetWin_1" });
    expect(p.ways[0]!.mechanism).toBe("electron-cdp");
    expect(p.ways[0]!.data["args"]).toContain("--remote-debugging-port=9333");
  });
  it("WebView2/Tauri: WebView2Loader.dll -> webview2-cdp with the environment variable", async () => {
    const p = await plan(["thing.exe", "WebView2Loader.dll"]);
    const w = p.ways.find((x) => x.mechanism === "webview2-cdp")!;
    expect(JSON.stringify(w.data)).toContain("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
  });
  it("Qt/WPF/WinForms -> UIA expected; Java -> Java Access Bridge listed", async () => {
    expect((await plan(["thing.exe", "Qt6Core.dll"])).ways[0]!.mechanism).toBe("uia");
    expect((await plan(["thing.exe", "PresentationFramework.dll"])).ways[0]!.mechanism).toBe("uia");
    expect((await plan(["thing.exe", "jvm.dll"])).ways.some((w) => w.mechanism === "java-access-bridge")).toBe(true);
  });
  it("a game engine with an empty UIA tree is honestly UNCONNECTABLE", async () => {
    const uia: UiaSniffDriver = { sniff: async () => ({ windowTitle: "Game", nodeCount: 1, byType: {}, editable: 0, buttons: 0, truncated: false }) };
    const p = await plan(["thing.exe", "UnityPlayer.dll"], { uia });
    expect(p.status).toBe("unconnectable");
    expect(p.unconnectable).toMatch(/no accessibility tree/);
  });
  it("nothing readable and no signature -> unconnectable with a reason", async () => {
    const d = fakeFsDeps([], { http: noCdp() });
    const p = planDesktop(await probeDesktop({ exePath: "C:/Nowhere/x.exe" }, d, { timeoutMs: 300 }));
    expect(p.status).toBe("unconnectable");
  });
});

describe("local Chromium page (CDP) and Notepad (UIA through an injected driver)", () => {
  const chrome = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((p) => fs.existsSync(p));
  it.skipIf(chrome === undefined)("a chat-like page opened with --remote-debugging-port is detected as CDP and planned as browser-cdp", { timeout: 60_000 }, async () => {
    const pagePort = 4961;
    const cdpPort = 4962;
    const server = http.createServer((_q, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<title>Fake Chat</title><textarea id=prompt></textarea><button id=send>Send</button><div id=log></div>");
    });
    await new Promise<void>((r) => server.listen(pagePort, "127.0.0.1", r));
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cdp-profile-"));
    const child = spawn(chrome!, ["--headless=new", "--remote-debugging-port=" + cdpPort, "--user-data-dir=" + profile, "--no-first-run", "--disable-gpu", "http://127.0.0.1:" + pagePort + "/"], { stdio: "ignore", windowsHide: true });
    try {
      let ev = null as Awaited<ReturnType<typeof probeDesktop>> | null;
      for (let i = 0; i < 40; i++) {
        ev = await probeDesktop({ exePath: chrome!, cmdline: "chrome --remote-debugging-port=" + cdpPort }, deps, { timeoutMs: 1500 });
        if (ev.cdp !== null && ev.cdp.targets.some((t) => t.title === "Fake Chat")) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(ev!.cdpPortFromCmdline).toBe(cdpPort);
      expect(ev!.cdp?.targets.some((t) => t.title === "Fake Chat")).toBe(true);
      const p = planDesktop(ev!);
      expect(p.ways[0]!.mechanism).toBe("browser-cdp");
      expect(p.ways[0]!.ready).toBe("now");
    } finally {
      killTreeSync(child.pid);
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise((r) => setTimeout(r, 500));
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } catch {
        /* the browser may still hold files for a moment: a leftover temp profile is harmless */
      }
    }
  });

  it.skipIf(!isWin)("Notepad: window class Win32 + an injected UIA sniff -> uia way, ready", async () => {
    const notepad = "C:/Windows/System32/notepad.exe";
    const uia: UiaSniffDriver = { sniff: async () => ({ windowTitle: "Untitled - Notepad", nodeCount: 14, byType: { Edit: 1, Button: 4 }, editable: 1, buttons: 4, truncated: false }) };
    const ev = await probeDesktop({ exePath: notepad, windowClass: "Notepad" }, { ...deps, http: noCdp() }, { timeoutMs: 1000, uia });
    const p = planDesktop(ev);
    expect(p.ways[0]!.mechanism).toBe("uia");
    expect(p.status).toBe("ready");
  });
});
