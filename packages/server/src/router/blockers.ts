/**
 * What is in the way of an app, in words a person can act on: what is blocking, what to do about it, and the app's own words. One list for
 * command lines, windows and the computer itself, the same for every app; an app that works (or whose other way works) is not in it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import { powershellProblem, type DiscoveredApp } from "../desktop-scan.js";
import type { FoundCliAgent } from "../agents.js";
import { APP_REGISTRY } from "../desktop-scan.js";
import { globalRedactor } from "../vault/redactor.js";
import type { Connection } from "./connect.js";
import type { DesktopAppView } from "./desktop/desktop-agent.js";

export interface Blocker {
  /** The app's id, or "computer" for what stops more than one app. */
  app: string;
  name: string;
  kind: "computer" | "cli" | "window";
  code: string;
  /** What is blocking. */
  what: string;
  /** What to do about it. */
  fix: string;
  /** What the app or Windows itself said, for whoever has to look deeper. */
  said?: string;
  at?: number;
}

const tidy = (text: string): string => text.replace(/\s+/g, " ").trim();
const cut = (text: string, max = 400): string => { const t = tidy(text); return t.length > max ? t.slice(0, max) + "…" : t; };
/** Never a key, and never the name of the user's folder: the report is made to be sent to somebody. */
const clean = (text: string): string => {
  const home = os.homedir();
  const t = globalRedactor.redact(text);
  return home.length > 3 ? t.split(home).join("~").split(home.replace(/\\/g, "\\\\")).join("~").split(home.replace(/\\/g, "/")).join("~") : t;
};

type Say = (name: string) => Pick<Blocker, "what" | "fix">;
const AGAIN = "then press Connect again.";

/** By the code a window's run ended with. `NAME` is the app. */
const WINDOW: Record<string, Say> = {
  NOT_RUNNING: (n) => ({ what: n + " has no open window.", fix: "Open " + n + " yourself, wait until its message box shows, " + AGAIN }),
  SIGN_IN: (n) => ({ what: n + " is showing a sign-in screen.", fix: "Sign in to " + n + " yourself (Harness-Studio never types a password), " + AGAIN }),
  NO_INPUT: (n) => ({ what: n + " shows no message box to type into. It is probably on a sign-in, welcome or update screen.", fix: "Open " + n + ", sign in and close any welcome or update message until you can type in its chat, " + AGAIN }),
  NOT_INSPECTABLE: (n) => ({ what: "Nothing in " + n + "'s window can be read, so Harness-Studio can't see where to type.", fix: "Close " + n + " completely, also from the tray near the clock, and press Connect: Harness-Studio then starts it in a way it can read." }),
  FOREGROUND: (n) => ({ what: "Windows did not let " + n + " come to the front.", fix: "Close full-screen programs and any Windows permission question, " + AGAIN }),
  NEEDS_FRONT: (n) => ({ what: n + " only takes a message while its window is in front, and Harness-Studio could not do that unseen.", fix: "Leave the mouse and keyboard alone for a few seconds after pressing Connect again. If that fails, close " + n + " completely and press Connect." }),
  NO_SEND: (n) => ({ what: n + " did not send the message that was typed.", fix: "Open " + n + ", stop any answer still being written and empty its message box, " + AGAIN }),
  NO_REPLY: (n) => ({ what: n + " took the message but gave no answer.", fix: "Type a short message in " + n + " yourself. If it doesn't answer you either, check its sign-in and your internet; when it does, " + "press Connect again." }),
  LIMIT: (n) => ({ what: n + "'s allowance is used up.", fix: "Wait until it resets, or use another plan in " + n + ". Until then the router uses your other apps." }),
  NO_MODEL: (n) => ({ what: "The model chosen in " + n + " can't be used on your account.", fix: "Choose another model in " + n + ", " + AGAIN }),
  OWNS_CHAT: (n) => ({ what: n + " is showing one of your own chats and offers no way to start a new one, so nothing was typed.", fix: "Open a new, empty chat in " + n + ", " + AGAIN }),
  OTHER_PROJECT: (n) => ({ what: n + " is working in another folder and could not be moved to this project.", fix: "Open this project's folder in " + n + ", " + AGAIN }),
  IN_USE: (n) => ({ what: "You are using " + n + " right now, so Harness-Studio leaves it alone.", fix: "Click on another window, " + AGAIN }),
  START: (n) => ({ what: "Windows did not start the helper that operates " + n + "'s window (Windows PowerShell).", fix: "Open Windows Security > Protection history. If something from Harness-Studio or PowerShell is listed there, look at it and decide whether to allow it; on a work or school computer ask its administrator. Then restart Harness-Studio." }),
  TIMEOUT: (n) => ({ what: "The computer was too slow to read " + n + "'s window in time.", fix: "Close heavy programs, wait until " + n + " has finished loading, " + AGAIN }),
  LAUNCH: (n) => ({ what: n + " could not be started.", fix: "Start " + n + " from the Start Menu. If it opens there, press Connect again; if not, reinstall it." }),
  NOT_FOUND: (n) => ({ what: n + "'s program was not found where it was.", fix: "Press Scan system. If it stays like this, reinstall " + n + "." }),
  REFUSED: (n) => ({ what: "Harness-Studio does not operate this window of " + n + ".", fix: "Read the reason below. If it is a sign-in or permission screen, finish it yourself, " + AGAIN }),
  UNSUPPORTED: () => ({ what: "Windows apps can't be operated on this computer.", fix: "Use the command-line apps or a provider key instead." }),
};
const SAME: Record<string, string> = { UNREADABLE: "NOT_INSPECTABLE", NO_NEW_CHAT: "OWNS_CHAT", NOT_FRESH: "OWNS_CHAT", PASSWORD: "SIGN_IN", NOT_EMPTY: "NO_SEND", INSERT: "NO_SEND", NO_OPTION: "NO_MODEL", NO_PICKER: "NO_MODEL", STALE: "TIMEOUT", GUARD: "NOT_RUNNING", CDP: "NOT_INSPECTABLE", NO_PATH: "NOT_FOUND" };

/** The code behind a failure whose record holds only its words (from before codes were kept, or a time limit). */
function codeOf(status: string, reason: string): string {
  if (/password field|sign(?:ed)?[- ]?in\b.*(?:screen|page)|log ?in (?:screen|page)/i.test(reason)) return "SIGN_IN";
  if (/its program is no longer at|path is unknown/i.test(reason)) return "NOT_FOUND";
  if (/starting it failed/i.test(reason)) return "LAUNCH";
  if (status === "not-running") return "NOT_RUNNING";
  if (status === "not-inspectable") return "NOT_INSPECTABLE";
  if (status === "unsupported") return "UNSUPPORTED";
  if (/was not ready after|took longer than/i.test(reason)) return "TIMEOUT";
  return "OTHER";
}

/** What is in the way of an app's window; null when nothing is known to be. */
export function blockerOfWindow(v: Pick<DesktopAppView, "id" | "name" | "installed" | "allowed" | "running" | "state" | "lastConnect">): Blocker | null {
  if (v.installed !== true || !v.allowed || v.state === "calibrating" || v.state === "running") return null;
  const last = v.lastConnect;
  if (last === null || last.ok || last.status === "stopped") return null;
  const byWords = codeOf(last.status, last.reason);
  const given = last.code === undefined || last.code === "ERROR" ? undefined : SAME[last.code] ?? last.code;
  const code = ["SIGN_IN", "NOT_FOUND", "LAUNCH"].includes(byWords) || given === undefined || WINDOW[given] === undefined ? byWords : given;
  let say = WINDOW[code]?.(v.name) ?? { what: v.name + " could not be connected.", fix: "Close and open " + v.name + ", then press Connect again. If it stays like this, copy the report and send it." };
  // Running without a window: in the tray, or started by an administrator, whose windows Windows hides from other programs.
  if (code === "NOT_RUNNING" && v.running) say = { what: v.name + " is running, but it has no window Harness-Studio can see.", fix: "Open it from the tray near the clock. If it was started \"as administrator\", close it and start it normally, " + AGAIN };
  return { app: v.id, name: v.name, kind: "window", code, ...say, said: cut(clean(last.reason)), at: last.at };
}

/** The command a user types for a command line. */
const commandOf = (file: string | undefined): string | null => (file === undefined ? null : file.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat|ps1)$/i, "") || null);

/** What is in the way of a command line; null when it works, is being tried, or was never tried. */
export function blockerOfCli(c: Pick<Connection, "agentId" | "name" | "state" | "note" | "tried" | "unavailable" | "relayDown" | "blocked" | "at">, file?: string): Blocker | null {
  const command = commandOf(file);
  const run = command === null ? "Open " + c.name + " once in a terminal" : "Run `" + command + "` once in a terminal";
  const said = [...c.tried].reverse().find((t) => !t.ok && tidy(t.error ?? "") !== "")?.error ?? c.note;
  const as = (code: string, what: string, fix: string): Blocker => ({ app: c.agentId, name: c.name, kind: "cli", code, what, fix, ...(tidy(said) !== "" ? { said: cut(clean(said)) } : {}), at: c.at });
  const test = "then press Test connection.";
  if (c.blocked === "needs-payment" || c.unavailable?.state === "BILLING_REQUIRED") return as("PAYMENT", c.name + "'s account has no credit or needs a paid plan.", "Add credit or change the plan on " + c.name + "'s own website, " + test);
  switch (c.state) {
    case "connected":
    case "testing":
    case "not tested":
      return null;
    case "not signed in":
    case "needs sign-in":
      return as("SIGN_IN", c.name + " is not signed in.", run + " and sign in, " + test);
    case "uses an API key":
      return as("API_KEY", c.name + " runs on an API key here instead of your own sign-in, so it is left out.", tidy(c.note) !== "" ? cut(c.note) : run + " and sign in with your account, " + test);
    case "quota exhausted":
    case "rate limited": {
      const back = c.unavailable !== undefined && c.unavailable.until > Date.now() ? " It is tried again at " + new Date(c.unavailable.until).toLocaleString() + "." : "";
      return as("LIMIT", c.name + "'s allowance is used up.", "Wait until it resets." + back + " Until then the router uses your other apps.");
    }
    case "busy":
      return c.relayDown === true
        ? as("HELPER_DOWN", c.name + "'s own settings send everything to a program on this computer that is not running.", "Start that program, or take it out of " + c.name + "'s settings, " + test)
        : as("NO_INTERNET", c.name + " could not reach its service.", "Check the internet connection, and any VPN or firewall, " + test);
    case "interactive only":
      return as("NO_PROMPT_MODE", c.name + "'s command line can't take a prompt from another program.", "Update " + c.name + " and press Scan system, or use its desktop app.");
    case "no way found":
      return /not found on this device/i.test(c.note)
        ? as("NOT_INSTALLED", c.name + " is no longer on this computer.", "Install it again, then press Scan system.")
        : as("NO_ANSWER", c.name + " starts, but gave no correct answer.", run + " to see what it says, finish any question it asks, update it, " + test);
    default:
      return null;
  }
}

export interface BlockerFacts {
  hasBrain: boolean;
  desktopConsent: boolean;
  platform: { ok: boolean; reason?: string };
  scanned: boolean;
  scanning: boolean;
  powershell: string | null;
  agents: Array<Pick<FoundCliAgent, "id" | "name" | "path" | "ready" | "problem">>;
  connections: Array<Parameters<typeof blockerOfCli>[0]>;
  windows: Array<Parameters<typeof blockerOfWindow>[0]>;
  mayUseCli(id: string): boolean;
  /** Requests that ended in a fault of the harness itself, newest last. */
  faults: Array<{ at: number; what: string }>;
}

/** Everything in the way on this computer: what stops several apps first. */
export function blockersOf(f: BlockerFacts): Blocker[] {
  const out: Blocker[] = [];
  const computer = (code: string, what: string, fix: string, said?: string, at?: number): void => void out.push({ app: "computer", name: "This computer", kind: "computer", code, what, fix, ...(said !== undefined && said !== "" ? { said: cut(clean(said)) } : {}), ...(at !== undefined ? { at } : {}) });
  if (!f.hasBrain) computer("NO_ROUTER_KEY", "The router has no key, so it sends no prompt anywhere.", "Settings > Routing: add the router key.");
  if (f.powershell !== null) computer("POWERSHELL", "Windows did not let Harness-Studio run Windows PowerShell, which finds and operates your apps. Without it most apps are not found and no window can be used.", "Open Windows Security > Protection history and see whether it was blocked there; on a work or school computer ask its administrator. Then restart Harness-Studio and press Scan system.", f.powershell);
  if (f.scanned && !f.scanning && f.agents.length === 0 && !f.windows.some((w) => w.installed === true)) computer("NOTHING_FOUND", "No AI app was found on this computer.", "Install one and press Scan system. If one is installed, type its folder in \"Add app by path\" below.");
  if (!f.platform.ok) computer("UNSUPPORTED", "Desktop windows can't be operated on this computer.", "Command-line apps and provider keys still work.", f.platform.reason);
  else if (!f.desktopConsent && f.windows.some((w) => w.installed === true)) computer("WINDOWS_OFF", "Desktop control is switched off, so no desktop app is used.", "Settings > Routing > Apps: switch on Allow desktop control.");
  const fault = f.faults.at(-1);
  if (fault !== undefined) computer("FAULT", "Harness-Studio itself had a fault.", "Try the same thing again. If it comes back, copy the report and send it.", fault.what, fault.at);

  const off = [...f.agents.filter((a) => !f.mayUseCli(a.id)).map((a) => a.name + " (command line)"), ...(f.desktopConsent ? f.windows.filter((w) => w.installed === true && !w.allowed).map((w) => w.name + " (desktop app)") : [])];
  if (off.length > 0) computer("SWITCHED_OFF", "Switched off, so never used: " + off.join(", ") + ".", "Leave them off, or switch on the ones you want in Settings > Routing > Apps.");

  const working = new Set(f.connections.filter((c) => c.state === "connected").map((c) => c.agentId));
  for (const c of f.connections) {
    if (!f.mayUseCli(c.agentId)) continue;
    const b = blockerOfCli(c, f.agents.find((a) => a.id === c.agentId)?.path);
    if (b !== null) out.push(b);
  }
  // Found, but its help shows no way to give it a prompt: it never got as far as a connection.
  for (const a of f.agents) {
    if (a.ready || a.problem === undefined || !f.mayUseCli(a.id) || f.connections.some((c) => c.agentId === a.id)) continue;
    if (/help (?:doesn't|does not) list|no one-shot|no headless/i.test(a.problem)) {
      // It runs, but only for a person at the keyboard; its own window, when there is one to use, does the work instead.
      if (f.desktopConsent && f.windows.some((w) => w.installed === true && w.allowed && blockerOfWindow(w) === null && APP_REGISTRY.find((r) => r.id === w.id)?.cli === a.id)) continue;
      out.push({ app: a.id, name: a.name, kind: "cli", code: "NO_PROMPT_MODE", what: a.name + "'s command line can't take a prompt from another program.", fix: "Update " + a.name + " and press Scan system, or use its desktop app if it has one.", said: cut(clean(a.problem)) });
      continue;
    }
    if (/no answer within/i.test(a.problem)) {
      out.push({ app: a.id, name: a.name, kind: "cli", code: "TIMEOUT", what: a.name + " was found, but it was too slow to answer.", fix: "Close heavy programs and press Scan system. If it stays like this, run `" + (commandOf(a.path) ?? a.id) + "` once in a terminal to see what it waits for.", said: cut(clean(a.problem)) });
      continue;
    }
    out.push({ app: a.id, name: a.name, kind: "cli", code: "NO_ANSWER", what: a.name + " was found, but it does not run here.", fix: "Run `" + (commandOf(a.path) ?? a.id) + "` once in a terminal to see what it says, update it, then press Scan system.", said: cut(clean(a.problem)) });
  }
  for (const w of f.windows) {
    const cli = APP_REGISTRY.find((r) => r.id === w.id)?.cli;
    // Its command line works, so its window is not needed.
    if (cli !== undefined && working.has(cli) && f.mayUseCli(cli)) continue;
    const b = blockerOfWindow(w);
    if (b !== null) out.push(b);
  }
  return out;
}

/** The installed release this server came with: the package.json above it, or the package's own in the source folder; the server's number otherwise. */
export function releaseVersion(fallback: string, from = path.dirname(fileURLToPath(import.meta.url))): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    for (const file of [path.join(dir, "package.json"), path.join(dir, "publish", "harness-studio", "package.json")]) {
      try {
        const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (doc.name === "harness-studio" && typeof doc.version === "string") return doc.version;
      } catch { /* not here */ }
    }
    if (path.dirname(dir) === dir) return fallback;
  }
}

/** The list as text to copy and send: what is blocking, the fix, the exact words, and which program and Windows it was on. */
export function reportOf(list: Blocker[], version: string): string {
  const head = "Harness-Studio " + version + " · Windows/OS " + os.release() + " · Node " + process.versions.node + " · " + new Date().toLocaleString();
  if (list.length === 0) return head + "\nNothing is blocking.";
  return [head, ...list.map((b, i) => [(i + 1) + ". " + b.name + (b.kind === "cli" ? " (command line)" : b.kind === "window" ? " (desktop app)" : "") + " [" + b.code + "]", "   Blocking: " + b.what, "   Fix: " + b.fix, ...(b.said !== undefined ? ["   It said: " + b.said] : [])].join("\n"))].join("\n\n");
}

const faults: Array<{ at: number; what: string }> = [];
const KEPT_MS = 60 * 60_000;
/** Keeps what went wrong inside the harness, for the list; the answer to the request itself stays short. */
export function noteFault(what: string): void {
  faults.push({ at: Date.now(), what: cut(clean(what)) });
  if (faults.length > 5) faults.shift();
}

type Ctx = Omit<ServerContext, "app">;
export interface BlockerScan { finished(): boolean; running(): boolean; agents(): FoundCliAgent[]; apps?(): DiscoveredApp[] }

export function currentBlockers(ctx: Ctx, scan: BlockerScan): Blocker[] {
  return blockersOf({
    hasBrain: ctx.routerSettings.brainProvider !== null, desktopConsent: ctx.desktop.consent, platform: ctx.desktop.driver.supported(),
    scanned: scan.finished(), scanning: scan.running(), powershell: powershellProblem(), agents: scan.agents(), connections: ctx.connections.view(), windows: ctx.desktop.view(),
    mayUseCli: (id) => ctx.routerSettings.mayUse("cli", id), faults: faults.filter((x) => Date.now() - x.at < KEPT_MS),
  });
}

export function registerBlockerRoutes(app: FastifyInstance, ctx: Ctx, scan: BlockerScan): void {
  const version = releaseVersion(ctx.config.version);
  app.get("/api/router/blockers", async (_request, reply) => {
    const blockers = currentBlockers(ctx, scan);
    return reply.send({ blockers, report: reportOf(blockers, version) });
  });
  // The chat says the same when nothing can take a prompt.
  ctx.modelRouter.setBlockers(() => currentBlockers(ctx, scan));
}
