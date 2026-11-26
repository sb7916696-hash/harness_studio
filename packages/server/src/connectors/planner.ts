/**
 * The planner: from probe evidence, an ordered list of ways (easiest and most reliable first) with explanations.
 * Ranking is the taxonomy's ease number, adjusted by live confirmations and the profile's failure counts.
 * Pure: no I/O, no app names.
 */
import type { Invocation } from "./capabilities.js";
import type { CliEvidence } from "./evidence.js";
import type { ConnectorProfile } from "./profile.js";
import type { DesktopEvidence } from "./probes/desktop.js";
import { mechanismById } from "./taxonomy.js";
import type { MechanismId, Outcome } from "./types.js";

export interface PlannedWay {
  id: string;
  mechanism: MechanismId;
  /** Effective rank: lower = tried first. */
  rank: number;
  ease: number;
  label: string;
  invocation: Invocation | null;
  /** true: a live probe succeeded; false: it failed; null: not probed (verified when run). */
  confirmed: boolean | null;
  /** The product can drive it today (taxonomy.implementedInProduct). */
  implemented: boolean;
  ready: "now" | "needs-relaunch" | "unverified";
  explain: string[];
  /** Mechanism-specific data (pty prompt regex, cdp port, relaunch env...). */
  data: Record<string, unknown>;
}

export type PlanStatus = "ready" | "no-way" | "unconnectable" | "needs-login" | "needs-payment";

export interface ConnectionPlan {
  subject: "cli" | "desktop" | "web";
  status: PlanStatus;
  ways: PlannedWay[];
  /** Mechanisms that give tools rather than answers (MCP server mode). */
  tools: PlannedWay[];
  unconnectable: string | null;
  explanation: string[];
}

const way = (mechanism: MechanismId, id: string, label: string, extra: Partial<PlannedWay> = {}): PlannedWay => {
  const m = mechanismById(mechanism);
  return { id, mechanism, rank: m.ease, ease: m.ease, label, invocation: null, confirmed: null, implemented: m.implementedInProduct, ready: "unverified", explain: [], data: {}, ...extra };
};

export function planCli(ev: CliEvidence, profile: ConnectorProfile | null = null): ConnectionPlan {
  const explanation: string[] = [];
  const ways: PlannedWay[] = [];
  const tools: PlannedWay[] = [];
  if (ev.target.resolved === null && !/[\\/]/.test(ev.target.command)) {
    return { subject: "cli", status: "no-way", ways, tools, unconnectable: null, explanation: ["'" + ev.target.command + "' was not found on PATH"] };
  }
  if (ev.basics?.spawnError != null && ev.capabilities.length === 0) explanation.push("the program could not be started: " + ev.basics.spawnError);

  for (const c of ev.capabilities) {
    if (c.mechanism === "acp") {
      const conf = ev.confirmations.acp;
      c.invocations.forEach((inv, i) => {
        const ok = conf?.ok === true && conf.args.join(" ") === inv.args.join(" ");
        const failed = conf !== undefined && !conf.ok;
        const w = way("acp", "acp:" + inv.id, "ACP over stdio (" + inv.args.join(" ") + ")", { invocation: inv, confirmed: ok ? true : failed ? false : null, ready: ok ? "now" : "unverified" });
        w.rank += i * 0.1 + (failed ? 200 : 0);
        w.explain.push(ok ? "initialize handshake answered (protocol " + String((conf?.detail as { protocolVersion?: number } | undefined)?.protocolVersion ?? "?") + ")" : failed ? "advertised in help but the handshake failed: " + (conf?.reason ?? "?") + "; kept as a last resort" : "advertised in help, not probed");
        ways.push(w);
      });
    } else if (c.mechanism === "mcp-worker") {
      const conf = ev.confirmations["mcp-worker"];
      for (const inv of c.invocations) {
        const ok = conf?.ok === true && conf.args.join(" ") === inv.args.join(" ");
        tools.push(way("mcp-worker", "mcp:" + inv.id, "MCP server mode (" + inv.args.join(" ") + ")", { invocation: inv, confirmed: ok ? true : conf !== undefined ? false : null, explain: [ok ? "MCP initialize answered; it provides tools, it does not answer prompts" : "MCP not confirmed: " + (conf?.reason ?? "not probed")] }));
      }
    } else if (c.mechanism === "http-api") {
      c.invocations.forEach((inv, i) => {
        const w = way("http-api", "http:" + inv.id, "local HTTP server (" + inv.args.join(" ") + ")", { invocation: inv, explain: ["serve subcommand found in help; the server is started on a free port and identified (OpenAI-compatible /v1, Ollama, health) when run"] });
        w.rank += i * 0.1;
        ways.push(w);
      });
    } else if (c.mechanism === "headless-structured" || c.mechanism === "headless-text") {
      c.invocations.forEach((inv, i) => {
        const w = way(c.mechanism, c.mechanism + ":" + inv.id, (c.mechanism === "headless-structured" ? "headless structured (" : "headless text (") + inv.args.join(" ") + ")", { invocation: inv, explain: ["from help: " + inv.id + "; stdin is closed so a program that reads it sees EOF"] });
        w.rank += i * 0.1;
        ways.push(w);
      });
    }
  }
  if (ev.pty?.available === true && ev.pty.isRepl) {
    const w = way("pty", "pty:repl", "PTY-driven interactive session", { confirmed: true, ready: "now", data: { promptRegex: ev.pty.promptRegex, bracketedPaste: ev.pty.bracketedPaste, altScreen: ev.pty.altScreen, ansi: ev.pty.usesAnsiColour, startupMs: ev.pty.startupMs } });
    w.explain.push("a PTY sniff saw an interactive program (prompt " + (ev.pty.promptRegex ?? "idle-detected") + (ev.pty.bracketedPaste ? ", bracketed paste on" : "") + (ev.pty.altScreen ? ", full-screen TUI: harder" : "") + ")");
    ways.push(w);
  } else if (ev.basics?.ttyRequired === true) {
    ways.push(way("pty", "pty:required", "PTY-driven interactive session", { explain: ["a plain run says it needs a terminal"], data: { promptRegex: null } }));
  } else if (ways.length === 0 && ev.pty !== null && !ev.pty.available) {
    explanation.push("no ACP/HTTP/headless way found and no pseudo-terminal exists here to sniff a REPL");
  }

  // Profile: failures demote a way; a remembered login/payment block is reported honestly instead of retried.
  if (profile !== null) {
    for (const w of ways) {
      const n = profile.failures[w.id] ?? 0;
      if (n >= 2) {
        w.rank += 300;
        w.explain.push("failed " + n + " times before: demoted");
      }
    }
    if (profile.lastSuccess !== null) {
      const w = ways.find((x) => x.id === profile.lastSuccess?.wayId);
      if (w !== undefined) {
        w.rank -= 0.05;
        w.explain.push("worked last time");
      }
    }
  }
  ways.sort((a, b) => a.rank - b.rank);
  let status: PlanStatus = ways.length > 0 ? "ready" : "no-way";
  if (profile?.blocked != null) {
    status = profile.blocked.outcome;
    explanation.push("last try ended '" + profile.blocked.outcome + "': sign in / pay in the app's own way, then retry");
  }
  if (ways.length === 0) {
    if (ev.pty?.available === true) {
      explanation.push("no headless or ACP way found; pseudo-terminal is available for interactive-only / PTY session");
    } else {
      explanation.push("no way found from help text or probes (" + (ev.notes.join("; ") || "no notes") + ")");
    }
  }
  else explanation.push("ways, easiest first: " + ways.map((w) => w.mechanism + (w.confirmed === false ? "(handshake failed)" : "")).join(" > "));
  return { subject: "cli", status, ways, tools, unconnectable: null, explanation };
}

export interface DesktopPlanOptions {
  /** Port the harness would use when it relaunches an Electron/WebView2 app. */
  relaunchPort?: number;
}

export function planDesktop(ev: DesktopEvidence, opts: DesktopPlanOptions = {}): ConnectionPlan {
  const ways: PlannedWay[] = [];
  const explanation: string[] = [];
  const port = opts.relaunchPort ?? 9333;
  const fw = (id: string) => ev.frameworks.find((f) => f.framework === id);
  const electron = fw("electron");
  const webview2 = fw("webview2");
  const chromium = fw("chromium");

  if (ev.cdp !== null) {
    const m: MechanismId = ev.cdp.isElectron || (electron !== undefined && electron.score >= 3) ? "electron-cdp" : webview2 !== undefined ? "webview2-cdp" : "browser-cdp";
    ways.push(way(m, m + ":live", "CDP already open on port " + ev.cdp.port + " (" + ev.cdp.browser + ")", { confirmed: true, ready: "now", data: { port: ev.cdp.port, targets: ev.cdp.targets.length }, explain: ["/json/version answered; " + ev.cdp.targets.length + " page target(s)"] }));
  } else if (electron !== undefined && electron.score >= 3) {
    ways.push(way("electron-cdp", "electron-cdp:relaunch", "relaunch with --remote-debugging-port=" + port, { ready: "needs-relaunch", data: { args: ["--remote-debugging-port=" + port, "--remote-allow-origins=http://127.0.0.1:" + port], port }, explain: ["Electron signature (" + electron.evidence.join(", ") + ")", "a running copy must be closed first; a single-instance app may hand the flag to the old process and ignore it"] }));
  } else if (chromium !== undefined && electron === undefined && webview2 === undefined) {
    ways.push(way("electron-cdp", "electron-cdp:relaunch-guess", "Chromium-class window: try relaunch with --remote-debugging-port=" + port, { ready: "needs-relaunch", data: { args: ["--remote-debugging-port=" + port, "--remote-allow-origins=http://127.0.0.1:" + port], port }, explain: ["window class is Chromium's; could be Electron, CEF or a browser: unverified"] }));
  }
  if (webview2 !== undefined && ev.cdp === null) {
    ways.push(way("webview2-cdp", "webview2-cdp:relaunch", "relaunch with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=" + port, { ready: "needs-relaunch", data: { env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + port + " --remote-allow-origins=http://127.0.0.1:" + port }, port }, explain: ["WebView2 signature (" + webview2.evidence.join(", ") + ")", "the app may set AdditionalBrowserArguments itself and override the variable"] }));
  }
  if (ev.uia !== null) {
    if (!ev.uiaOpaque) ways.push(way("uia", "uia:tree", "UI Automation (" + ev.uia.editable + " editable, " + ev.uia.buttons + " buttons, " + ev.uia.nodeCount + " nodes)", { confirmed: true, ready: "now", explain: ["accessibility tree is rich enough to find an input and a send control"] }));
    else ways.push(way("uia", "uia:poor", "UI Automation on an almost empty tree (" + ev.uia.nodeCount + " nodes)", { confirmed: false, ready: "unverified", rank: 120, explain: ["tree is nearly empty: for Chromium/Electron switch accessibility on (--force-renderer-accessibility); for custom-drawn UI this will not work"] }));
  } else if (fw("wpf") ?? fw("winforms") ?? fw("qt") ?? fw("win32") ?? fw("uwp-appx") ?? fw("flutter")) {
    ways.push(way("uia", "uia:expected", "UI Automation (not sniffed)", { explain: ["framework exposes UIA (" + ev.frameworks.map((f) => f.framework).join(", ") + ")"] }));
  }
  if (fw("java") !== undefined) ways.push(way("java-access-bridge", "jab", "Java Access Bridge", { explain: ["Java runtime found; needs the bridge enabled (jabswitch -enable). Not implemented in the product yet"] }));
  const gameOnly = fw("game-engine") !== undefined && ways.every((w) => w.mechanism === "uia" && w.confirmed === false);
  if (ev.uia !== null || ev.frameworks.length > 0) {
    ways.push(way("clipboard-sendinput", "clipboard", "clipboard + SendInput (last resort)", { explain: ["works on any focused window but blind: cannot read a reply back without OCR"] }));
    ways.push(way("ocr-vision", "ocr", "OCR / vision on screenshots", { explain: ["last resort for apps without an accessibility tree; needs a vision model; not implemented yet"] }));
    // The universal last resort, after every protocol way: operate the window like a person. Not offered for a window with nothing to read or type into.
    if (!gameOnly) {
      ways.push(way("human-like", "human-like", "operate the window like a person (last resort)", {
        data: { modes: ["background", "brief-foreground"], readBack: ["uia-text", "clipboard-copy", "ocr"], ocr: "Windows.Media.Ocr (local, needs an OCR language pack)" },
        explain: [
          "finds the message box, puts the prompt in (UIA value pattern, else clipboard paste with the clipboard saved and restored), sends, waits for the reply to settle and reads only text that was not there before",
          "background (no focus change, no key) when the app allows the UIA value + invoke patterns; otherwise the window comes forward briefly and the previous window is restored: the mode used is always recorded",
          ...(ev.uiaOpaque ? ["the accessibility tree is nearly empty: the window is first asked for its tree; if it stays empty no input can be found, so nothing is typed. When only the reply is invisible to UIA it is read by clipboard copy or OCR (Windows.Media.Ocr)"] : []),
        ],
      }));
    }
  }
  ways.sort((a, b) => a.rank - b.rank);
  const usable = ways.filter((w) => w.implemented && w.mechanism !== "clipboard-sendinput");
  let unconnectable: string | null = null;
  if (gameOnly || (ways.length === 0)) {
    unconnectable = gameOnly
      ? "custom-rendered game/engine window: no accessibility tree and no CDP. Only OCR/vision could read it, and nothing reliable can type into it"
      : "no signature found: no Electron/WebView2/UIA evidence and the install folder could not be read";
  } else if (usable.length === 0) {
    unconnectable = "only blind last-resort ways remain (clipboard/SendInput, OCR): no way to read a reply back reliably";
  }
  explanation.push(ways.length > 0 ? "ways, easiest first: " + ways.map((w) => w.mechanism).join(" > ") : "no way");
  return { subject: "desktop", status: unconnectable !== null ? "unconnectable" : "ready", ways, tools: [], unconnectable, explanation };
}

export function planWeb(url: string): ConnectionPlan {
  return { subject: "web", status: "ready", ways: [way("browser-cdp", "browser-cdp:" + url, "open " + url + " in the harness browser over CDP", { ready: "now", explain: ["a web app or PWA needs no desktop access at all"] })], tools: [], unconnectable: null, explanation: ["web app: browser-cdp"] };
}

export const OUTCOME_STOPS: ReadonlySet<Outcome> = new Set<Outcome>(["ok", "needs-login", "needs-payment"]);
