/**
 * Integration of the generic connector layer into the live router (docs/engineering/live/universal-connector.md section 4).
 * Class labels: "local live probe" = real child processes of the fake-CLI fixture are probed by the real probes;
 * "mock runner" = the answer a way gives is a stand-in (the Runner hook), so it proves wiring, not that a real CLI answers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLI_AGENTS } from "../src/agents.js";
import { ProfileStore } from "../src/connectors/index.js";
import { Connections, FINDER_VERSION } from "../src/router/connect.js";
import { badgeOfMechanism, realProfileFs, waysFromPlan } from "../src/router/connector-bridge.js";
import type { Runner } from "../src/router/transports.js";
import { fake } from "./fixtures/connectors/testbed.js";

const TOOL_CALL = '<tool_call>{"name": "Write", "arguments": {"file_path": "probe.txt", "content": "ok"}}</tool_call>';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "conn-int-"));

function runnerThat(text: string, stderr = "", code = 0, seen: string[][] = []): Runner {
  return async function* ({ way }) {
    seen.push(way?.args ?? []);
    yield { type: "text", text };
    yield { type: "exit", code, stderr };
  };
}

function hooks(profileDir: string, target: ReturnType<typeof fake>, run: Runner) {
  return { run, help: async () => "", locate: async () => process.execPath, unknownCli: { target: () => target, profiles: new ProfileStore(profileDir, realProfileFs), timeoutMs: 8000 } };
}

describe("step 1: way finder falls back to the generic probes for a CLI the table does not know", () => {
  it("the finder version was raised so old results are not kept", () => {
    expect(FINDER_VERSION).toBe(11); // 11: results found with the TUI `--prompt` way are not kept (e2e finding F3)
  });

  it("badges come from the taxonomy", () => {
    expect([badgeOfMechanism("acp"), badgeOfMechanism("http-api"), badgeOfMechanism("headless-text"), badgeOfMechanism("headless-structured"), badgeOfMechanism("pty"), badgeOfMechanism("mcp-worker")]).toEqual(["CLI-ACP", "LOCAL-HTTP", "CLI-HEADLESS", "CLI-HEADLESS", "PTY", "MCP-WORKER"]);
  });

  it("local live probe + mock runner: an unknown headless CLI is probed, registered, tried and its profile stored", { timeout: 60_000 }, async () => {
    const dir = tmp();
    const seen: string[][] = [];
    const id = "unknown-headless-" + Date.now();
    const conns = new Connections(null, hooks(dir, fake("headless-text"), runnerThat(TOOL_CALL, "", 0, seen)));
    expect(CLI_AGENTS.some((d) => d.id === id)).toBe(false);
    const c = await conns.connect({ id, name: "Fake headless", ready: true, version: "1" });
    expect(c.state).toBe("connected");
    expect(c.transport).toBe("CLI-HEADLESS");
    expect(c.way?.plannedId).toMatch(/^headless-text:/);
    // no read-only mode in its help: said so, so wayMayAct treats it as able to act
    expect(c.way?.id).toMatch(/^no read-only mode/);
    expect(seen[0]).toContain("{prompt}");
    expect(c.explain?.join("\n")).toMatch(/headless-text/);
    const profile = new ProfileStore(dir, realProfileFs).load("node");
    expect(profile?.lastSuccess?.wayId).toMatch(/^headless-text:/);
    CLI_AGENTS.splice(CLI_AGENTS.findIndex((d) => d.id === id), 1);
  });

  it("local live probe + mock runner: a login text is a state, remembered, and not tried again until forced", { timeout: 60_000 }, async () => {
    const dir = tmp();
    const id = "unknown-login-" + Date.now();
    let runs = 0;
    const run: Runner = async function* () {
      runs++;
      yield { type: "text", text: "" };
      yield { type: "exit", code: 1, stderr: "Error: not logged in. Please login first." };
    };
    const first = await new Connections(null, hooks(dir, fake("login"), run)).connect({ id, name: "Fake login", ready: true, version: "1" });
    expect(first.state).toMatch(/not signed in|needs sign-in/);
    const afterFirst = runs;
    expect(afterFirst).toBeGreaterThan(0);
    // a new process (fresh Connections), same stored profile: reported without a single run
    const second = await new Connections(null, hooks(dir, fake("login"), run)).connect({ id, name: "Fake login", ready: true, version: "1" });
    expect(second.state).toBe("needs sign-in");
    expect(runs).toBe(afterFirst);
    expect(second.explain?.join(" ")).toMatch(/needs-login/);
    // forced (the user signed in and asks again): tried again
    await new Connections(null, hooks(dir, fake("login"), run)).connect({ id, name: "Fake login", ready: true, version: "1" }, { force: true });
    expect(runs).toBeGreaterThan(afterFirst);
    const i = CLI_AGENTS.findIndex((d) => d.id === id);
    if (i >= 0) CLI_AGENTS.splice(i, 1);
  });

  it("waysFromPlan keeps only ways the live runners can drive", { timeout: 60_000 }, async () => {
    const { discoverCli, realDeps } = await import("../src/connectors/index.js");
    const d = await discoverCli(fake("headless-json"), realDeps(), null, { pty: "never", timeoutMs: 8000 });
    const ways = waysFromPlan(d.plan, d.evidence.target.resolved, fake("headless-json").baseArgs);
    expect(ways.every((w) => w.transport === "CLI-HEADLESS")).toBe(true);
    expect(d.plan.ways[0]?.mechanism).toBe("headless-structured");
    expect(ways.length).toBeGreaterThan(0);
  });
});

describe("step 2: PTY readiness uses renderTerminal and the cookbook prompt regexes; launch uses launchSpec", () => {
  it("a ConPTY-style repaint (prompt, blank rows, no trailing space) is recognised as a prompt", async () => {
    const { atPrompt, waitsForInput, screenOf } = await import("../src/router/pty-agent.js");
    const repaint = "Fake ready\r\n>\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n\x1b[K\r\n";
    expect(screenOf(repaint)).toBe("Fake ready\n>");
    expect(atPrompt(repaint)).toBe(true);
    expect(waitsForInput(repaint)).toBe(true);
    expect(atPrompt("Loading...\r\n")).toBe(false);
    // an overwritten spinner line does not hide the prompt
    expect(atPrompt("working \rdone\r\n> ")).toBe(true);
  });

  it("launch spec: .cmd through cmd.exe, .ps1 through PowerShell, plain exe unchanged", async () => {
    const { ptyLaunch } = await import("../src/router/pty-agent.js");
    expect(ptyLaunch("C:/x/tool.cmd", ["a b"], "win32").file.toLowerCase()).toMatch(/cmd(\.exe)?$/);
    expect(ptyLaunch("C:/x/tool.ps1", [], "win32").file).toBe("powershell.exe");
    expect(ptyLaunch("/usr/bin/tool", ["x"], "linux")).toEqual({ file: "/usr/bin/tool", args: ["x"] });
  });

  it("local live (real node-pty + fake REPL fixture): the prompt is reached and a reply is read", { timeout: 60_000 }, async () => {
    const { ptyAgentStream, ptyTiming } = await import("../src/router/pty-agent.js");
    const { realPty } = await import("../src/connectors/deps.js");
    const probe = await realPty(process.execPath, ["-e", "setTimeout(()=>{},200)"]);
    if (probe === null) return; // no pseudo-terminal here
    probe.kill();
    Object.assign(ptyTiming, { readyQuietMs: 6_000, readyMaxMs: 15_000, answerQuietMs: 1_500, answerMaxMs: 15_000 });
    const t = fake("pty-repl");
    const t0 = Date.now();
    const events: Array<{ type: string }> = [];
    const req = { model: "x", system: "", tools: [], messages: [{ id: "1", role: "user" as const, blocks: [{ kind: "text" as const, text: "say hi" }] }] };
    for await (const e of ptyAgentStream("fake-repl", { file: process.execPath, args: t.baseArgs ?? [] }, { ...process.env }, req as never, os.tmpdir(), new AbortController().signal)) events.push(e);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(events.map((e) => e.type)).toContain("finish");
    // the early exit on a visible prompt means it did not wait the whole 6 s quiet period before pasting
    expect(Date.now() - t0).toBeLessThan(25_000);
  });
});

describe("step 3: a CLI the user adds by command is probed and its profile stored; stale profiles are re-probed", () => {
  it("local live probe + mock runner: addCommand connects it and keeps it across a scan", { timeout: 60_000 }, async () => {
    const dir = tmp();
    const t = fake("headless-text");
    const conns = new Connections(null, { run: runnerThat(TOOL_CALL), help: async () => "", locate: async () => process.execPath, unknownCli: { target: () => t, profiles: new ProfileStore(dir, realProfileFs), timeoutMs: 8000 } });
    const c = await conns.addCommand(process.execPath);
    expect(c.state).toBe("connected");
    await conns.connectAll([]); // a scan that does not list it must not drop it
    expect(conns.view().some((x) => x.agentId === c.agentId)).toBe(true);
    const stored = new ProfileStore(dir, realProfileFs).load("node");
    expect(stored?.probeVersion).toBeDefined();
    const i = CLI_AGENTS.findIndex((d) => d.id === c.agentId);
    if (i >= 0) CLI_AGENTS.splice(i, 1);
  });

  it("a stored profile whose app version changed is probed again (staleReason)", async () => {
    const { newProfile, staleReason } = await import("../src/connectors/index.js");
    const p = newProfile({ command: "x", resolvedPath: "C:/x.exe", appVersion: "1.0", now: 1 });
    expect(staleReason(p, { appVersion: "2.0", resolvedPath: "C:/x.exe" }, 2)).toMatch(/upgraded/);
    expect(staleReason(p, { appVersion: "1.0", resolvedPath: "C:/x.exe" }, 2)).toBeNull();
  });
});

describe("step 4: desktop probes feed the way order and the honest UNCONNECTABLE reason (local fixture folders, no window is touched)", () => {
  const appDir = (files: string[]) => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "fixture.exe"), "");
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), "");
    }
    return path.join(d, "fixture.exe");
  };

  it("an Electron folder ranks CDP (relaunch with the port flag) before UIA, and human-like last", async () => {
    const { planForApp, desktopWaysFromPlan } = await import("../src/router/desktop/connector-bridge.js");
    const { plan } = await planForApp({ exePath: appDir(["resources/app.asar", "chrome_100_percent.pak"]) }, { timeoutMs: 1000, relaunchPort: 9444 });
    expect(plan.ways[0]?.mechanism).toBe("electron-cdp");
    expect(plan.ways[0]?.data["args"]).toContain("--remote-debugging-port=9444");
    expect(plan.ways[plan.ways.length - 1]?.mechanism).toBe("human-like");
    expect(desktopWaysFromPlan(plan)[0]?.way).toBe("electron-cdp");
  });

  it("a WebView2 folder relaunches through the environment variable, not a flag", async () => {
    const { planForApp } = await import("../src/router/desktop/connector-bridge.js");
    const { plan } = await planForApp({ exePath: appDir(["WebView2Loader.dll"]) }, { timeoutMs: 1000, relaunchPort: 9445 });
    const w = plan.ways.find((x) => x.mechanism === "webview2-cdp");
    expect((w?.data["env"] as Record<string, string>)["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"]).toContain("--remote-debugging-port=9445");
  });

  it("the UIA sniff adapter reads one snapshot and counts controls", async () => {
    const { uiaSniffDriver } = await import("../src/router/desktop/connector-bridge.js");
    const win = { hwnd: 1, pid: 2, title: "T", className: "c", rect: [0, 0, 800, 600] as [number, number, number, number], visible: true, exePath: "C:/x/a.exe", version: "" };
    const base = { automationId: "", className: "", rect: [0, 0, 1, 1] as [number, number, number, number], focusable: true, enabled: true, offscreen: false, depth: 1 };
    const driver = { supported: () => ({ ok: true as const }), listWindows: async () => [win], snapshot: async () => ({ seq: 1, hwnd: 1, title: "T", rect: win.rect, truncated: false, walked: 3, nodes: [{ ...base, id: "a", type: "Edit", name: "m" }, { ...base, id: "b", type: "Button", name: "Send" }, { ...base, id: "c", type: "Text", name: "hi" }] }) } as never;
    const s = await uiaSniffDriver(driver).sniff({ exePath: "C:/x/a.exe" });
    expect(s).toMatchObject({ nodeCount: 3, editable: 1, buttons: 1 });
  });

  it("an unregistered GUI app gets a specific reason from its install folder, and a game folder is reported as such", async () => {
    const { explainUnconnectable } = await import("../src/desktop-scan.js");
    const mk = (p: string) => ({ id: "candidate:x", name: "x", kind: "gui", path: p, running: false, sources: [], evidence: [], transport: null, status: "not connectable", reasonCode: "GUI_ONLY_NO_PROGRAMMATIC_INTERFACE", humanReason: "", fixHint: "", ways: [], connectability: "UNCONNECTABLE", connectabilityNote: "generic" }) as never as Parameters<typeof explainUnconnectable>[0];
    const el = mk(appDir(["resources/app.asar"]));
    await explainUnconnectable(el);
    expect(el.connectabilityNote).toMatch(/electron-cdp/);
    expect(el.connectability).toBe("UNCONNECTABLE"); // the status is not upgraded: the registry has no window data for it
    const game = mk(appDir(["UnityPlayer.dll"]));
    await explainUnconnectable(game);
    expect(game.connectabilityNote).toMatch(/Its install folder|custom-rendered|accessibility/i);
  });
});

describe("step 5: endpoint injection claims the local model only when the endpoint's counter moved", () => {
  it("local live (stand-in OpenAI endpoint + fake CLI processes): env route claims it; a CLI that ignores it does not", { timeout: 120_000 }, async () => {
    const { startOpenAiMock, TOKEN } = await import("./fixtures/connectors/testbed.js");
    const { runWithLocalEndpoint, prepareInjection } = await import("../src/router/local-endpoint.js");
    const { realDeps } = await import("../src/connectors/index.js");
    const mock = await startOpenAiMock();
    const dir = tmp();
    try {
      const ep = { baseUrl: mock.baseUrl, hits: () => mock.hits() };
      const used = await runWithLocalEndpoint(fake("endpoint-env"), realDeps(), ep, dir, { prompt: "Reply with " + TOKEN, expect: "LOCAL-ENDPOINT-ANSWER", timeoutMs: 20_000 });
      expect(used.run.outcome).toBe("ok");
      expect(used.usesLocalModel).toBe(true);
      // a CLI whose help documents nothing: conventional variables are set, the CLI ignores them, the counter stays still: no claim
      const ignored = await runWithLocalEndpoint(fake("headless-text"), realDeps(), ep, dir, { prompt: "Reply with " + TOKEN, timeoutMs: 20_000 });
      expect(ignored.injection.confidence).toBe("conventional");
      expect(ignored.usesLocalModel).toBe(false);
      expect(ignored.note).toMatch(/NOT claimed/);
    } finally {
      await mock.close();
    }
    // files are written only inside the sandbox directory
    const prep = prepareInjection("  --config <file>  config file (YAML)\n  api_base: the endpoint\n", { baseUrl: "http://127.0.0.1:1/v1" }, dir);
    for (const w of prep.written) expect(path.relative(dir, w).startsWith("..")).toBe(false);
    expect(prep.refused).toEqual([]);
  });
});

describe("step 5: login and payment are states in the autopilot report, with the plan's explanation", () => {
  it("noteBlocked and waitingFrom", async () => {
    const { noteBlocked } = await import("../src/autopilot/run.js");
    const { waitingFrom } = await import("../src/autopilot/service.js");
    const facts = { desktopApps: 0, signInNeeded: [] as Array<{ id: string; name: string }>, failingSources: [] };
    noteBlocked(facts as never, [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }], [
      { agentId: "a", name: "A", state: "needs sign-in", blocked: "needs-login", explain: ["last try ended 'needs-login'"] },
      { agentId: "b", name: "B", state: "quota exhausted", blocked: "needs-payment", note: "Needs payment or credits" },
      { agentId: "c", name: "C", state: "connected" },
    ]);
    expect(facts.signInNeeded.map((x) => x.id)).toEqual(["a"]);
    expect((facts as never as { paymentNeeded: Array<{ id: string }> }).paymentNeeded.map((x) => x.id)).toEqual(["b"]);
    expect((facts as never as { connectionExplain: Array<{ id: string }> }).connectionExplain[0]?.id).toBe("a");
    const waiting = waitingFrom(facts as never, true);
    expect(waiting.map((w) => w.kind)).toEqual(["sign-in", "payment"]);
    expect(waiting[1]?.text).toMatch(/not a failure/);
  });

  it("the model router shows the way a candidate chose and why in its ranking", async () => {
    const { ModelRouter } = await import("../src/router/models.js");
    const m = new ModelRouter({} as never);
    m.noteCandidateWays([{ app: "x", way: "acp", wayReason: "easiest way that works" }]);
    expect((m as never as { wayNote(a: string): string }).wayNote("x")).toBe("; way acp: easiest way that works");
    expect((m as never as { wayNote(a: string): string }).wayNote("y")).toBe("");
  });
});
