/**
 * The last rung: an agent that only runs interactively (no one-shot flag, no ACP, no server, no MCP
 * mode: Freebuff) driven through a hidden pseudo-terminal, the way tmux- and PTY-based harnesses
 * drive them (68 of the 238 harnesses in the awesome-cli-coding-agents list do this).
 *
 * Harness-Studio starts the agent in a PTY, waits until its screen is quiet (ready), pastes the prompt in
 * the terminal's bracketed-paste mode and presses Enter, then reads what it prints until the screen
 * is quiet again, with the terminal's colour and cursor codes stripped, and takes Harness-Studio commands
 * from it. The agent keeps its own tools here (nothing can switch them off), so this way is used
 * only for an agent the user gave direct file access, between a folder snapshot and a diff.
 */
import crypto from "node:crypto";
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { parseReply, textModePrompt } from "./cli-text.js";
import { createRunSandbox, forbiddenIn } from "./run-sandbox.js";
import { COOKBOOK } from "../connectors/cookbook.js";
import { launchSpec } from "../connectors/deps.js";
import { renderTerminal } from "../connectors/runner.js";
import { unwrapShim } from "../agents.js";
import { quietPtyKill } from "../pty-kill.js";

interface Pty {
  pid?: number;
  onData(cb: (d: string) => void): void;
  onExit(cb: () => void): void;
  write(d: string): void;
  kill(): void;
}
interface PtyModule {
  spawn(file: string, args: string[], opts: Record<string, unknown>): Pty;
}

/** Terminal colour, cursor and title codes, and lone carriage returns. */
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\r(?!\n)/g;

export function stripTerminal(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(ANSI, "").replace(/[─-╿▀-▟]+/g, " ").replace(/[ \t]+\n/g, "\n");
}

/** Words of a screen that asks the user to set the agent up, sign in or choose something. */
export const SETUP_SCREEN = /\b(?:sign[ -]?in|log[ -]?in|login|authenticate|api key|choose (?:a|an|your)|select (?:a|an|your)|pick (?:a|an|your)|which provider|get started|set ?up|onboarding|trust (?:this|the) folder|do you trust)\b/i;

/** A screen that offers a web page (a sign-in, key or download page): Harness-Studio never answers it, because Enter there opens the browser. */
export const URL_OFFER = /https?:\/\/\S+[\s\S]*\b(?:open|visit|browser|authori[sz]e|sign|key|token|get)\b|\b(?:open|visit|browser|authori[sz]e|sign|key|token|get)\b[\s\S]*https?:\/\/\S+/i;

/** A screen that is clearly waiting for a message: its last line ends in a prompt character, or it invites one in words. */
const PROMPT_RES = COOKBOOK.repl.promptRegexes.map((r) => new RegExp(r));

/**
 * The screen as a person sees it (carriage-return overwrites applied, escapes gone, trailing blank rows dropped): on Windows ConPTY repaints
 * every row, so a prompt arrives as ">" followed by blank rows and loses its trailing space; a prompt regex only fits after that is removed.
 */
export const screenOf = (raw: string): string => renderTerminal(stripTerminal(raw));

/** The last visible line is a prompt of the generic REPL kinds the connector cookbook lists. */
export const atPrompt = (raw: string): boolean => {
  const t = screenOf(raw);
  return PROMPT_RES.some((r) => r.test(t));
};

/** How the program is started in the terminal: an npm shim runs as the script it wraps, a .cmd/.bat through cmd.exe, a .ps1 through PowerShell (connectors/deps.ts launchSpec). */
export function ptyLaunch(file: string, args: string[], platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  const shim = platform === "win32" ? unwrapShim(file) : null;
  if (shim !== null) return { file: shim.command, args: [...shim.prefix, ...args] };
  const l = launchSpec(file, args, platform);
  return { file: l.cmd, args: l.args };
}

export function waitsForInput(screen: string): boolean {
  if (atPrompt(screen)) return true;
  const lines = screen.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  const last = lines.at(-1) ?? "";
  if (/[>›❯»]\s*[│|]?\s*$/.test(last)) return true;
  return /\b(?:type (?:your|a) (?:message|prompt|task)|ask (?:me )?anything|send a message|enter (?:your )?(?:prompt|message|task)|what can i help|how can i help|\/help for)\b/i.test(lines.slice(-8).join("\n"));
}

/** Times (tests shorten them). */
export const ptyTiming = { readyQuietMs: 4_000, readyMaxMs: 60_000, answerQuietMs: 10_000, answerMaxMs: 15 * 60_000 };

async function loadPty(): Promise<PtyModule> {
  const mod = (await import("node-pty")) as unknown as PtyModule & { default?: PtyModule };
  return mod.default ?? mod;
}

/** Waits until nothing new has been printed for `quietMs` (or `maxMs` in all); `early` ends it sooner once the screen has been still for 600 ms (a prompt is showing). */
function quiet(last: () => number, quietMs: number, maxMs: number, signal: AbortSignal, early?: () => boolean): Promise<void> {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = setInterval(() => {
      if (signal.aborted || Date.now() - last() >= quietMs || Date.now() - started >= maxMs || (early !== undefined && Date.now() - last() >= 600 && early())) {
        clearInterval(tick);
        resolve();
      }
    }, 250);
  });
}

/** One step of an interactive-only agent through a hidden terminal. */
export async function* ptyAgentStream(agentId: string, command: { file: string; args: string[] }, env: NodeJS.ProcessEnv, req: HarnessModelRequest, cwd: string, signal: AbortSignal, load: () => Promise<PtyModule> = loadPty): AsyncGenerator<ProviderEvent> {
  let pty: Pty;
  // The agent's config / history files and TEMP are one harness-owned directory, removed afterwards;
  // `--continue` and the like are never passed (the terminal starts a new session).
  const sandbox = createRunSandbox({ taskId: crypto.randomUUID(), agentId });
  const resumes = forbiddenIn(agentId, command.args);
  if (resumes.length > 0) {
    sandbox.dispose();
    yield { type: "error", error: { kind: "invalid_request", detail: "Refusing to run " + agentId + " with " + resumes.join(", ") + ": a harness call never resumes the user's session." } };
    return;
  }
  try {
    const launch = ptyLaunch(command.file, command.args);
    pty = (await load()).spawn(launch.file, launch.args, { name: "xterm-256color", cols: 220, rows: 60, cwd, env: { ...env, ...sandbox.env(), TERM: "xterm-256color" }, useConpty: true });
  } catch (e) {
    sandbox.dispose();
    yield { type: "error", error: { kind: "network", detail: "Could not start " + agentId + " in a terminal: " + (e as Error).message } };
    return;
  }
  let screen = "";
  let lastOutput = Date.now();
  let exited = false;
  pty.onData((d) => {
    screen += d;
    lastOutput = Date.now();
  });
  pty.onExit(() => {
    exited = true;
  });
  try {
    yield { type: "answered-by", appId: agentId, modelId: null, transport: "PTY", modelSource: "requested" };
    yield { type: "thinking-delta", text: "Driving " + agentId + " through a hidden terminal (it has no other way in)…\n" };
    await quiet(() => lastOutput, ptyTiming.readyQuietMs, ptyTiming.readyMaxMs, signal, () => atPrompt(screen) && !SETUP_SCREEN.test(stripTerminal(screen)) && !URL_OFFER.test(stripTerminal(screen)));
    if (exited) {
      yield { type: "error", error: { kind: "network", detail: agentId + " exited in the terminal: " + stripTerminal(screen).trim().slice(-200) } };
      return;
    }
    // A first-run, sign-in or provider-picker screen is the user's to answer, never Harness-Studio's:
    // pressing Enter there picks an option or opens a web page (cline opened openrouter.ai/models).
    const ready = stripTerminal(screen);
    if (SETUP_SCREEN.test(ready) || URL_OFFER.test(ready)) {
      yield { type: "error", error: { kind: "auth", detail: agentId + " is showing its own setup or sign-in screen; open it once in a terminal and finish its setup: " + ready.trim().replace(/\s+/g, " ").slice(-200) } };
      return;
    }
    // Fail closed: a screen that is not clearly waiting for a message gets nothing, not even Enter. The agent may be loading, or
    // showing a menu in words Harness-Studio does not know; a key pressed there can pick an option or open a web page.
    if (!waitsForInput(ready)) {
      yield { type: "error", error: { kind: "auth", detail: agentId + " did not show an input prompt, so Harness-Studio sent it nothing; open it once in a terminal and finish its setup: " + ready.trim().replace(/\s+/g, " ").slice(-200) } };
      return;
    }
    const before = screen.length;
    // A setup, sign-in or web-page screen that appeared after the first key stops everything: no further key is sent.
    const unsafe = () => {
      const now = stripTerminal(screen.slice(before));
      return SETUP_SCREEN.test(now) || URL_OFFER.test(now);
    };
    // Bracketed paste keeps a multi-line prompt as one message; Enter sends it.
    const prompt = textModePrompt(req).replace(/\r?\n/g, "\n");
    pty.write("\x1b[200~" + prompt + "\x1b[201~");
    await new Promise((r) => setTimeout(r, 800));
    pty.write("\r");
    lastOutput = Date.now();
    // Some TUIs take a paste as text in the box and need Enter again; some ignore bracketed paste.
    // If the screen hasn't moved on (still idle at its input), press Enter again, then type it.
    const working = () => /thinking|working|running|generating|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏|tool_call/i.test(stripTerminal(screen.slice(before)));
    await new Promise((r) => setTimeout(r, 4_000));
    if (!working()) {
      if (unsafe()) {
        yield { type: "error", error: { kind: "auth", detail: agentId + " showed a setup or sign-in screen after the prompt was sent; Harness-Studio pressed nothing more. Open it once in a terminal and finish its setup." } };
        return;
      }
      pty.write("\r");
      await new Promise((r) => setTimeout(r, 4_000));
    }
    if (!working()) {
      if (unsafe()) {
        yield { type: "error", error: { kind: "auth", detail: agentId + " showed a setup or sign-in screen after the prompt was sent; Harness-Studio typed nothing more. Open it once in a terminal and finish its setup." } };
        return;
      }
      // One line, typed: newlines would send it early.
      pty.write(prompt.replace(/\n+/g, " ") + "\r");
    }
    lastOutput = Date.now();
    await quiet(() => lastOutput, ptyTiming.answerQuietMs, ptyTiming.answerMaxMs, signal);
    if (signal.aborted) return;
    const answer = stripTerminal(screen.slice(before));
    const { text, calls } = parseReply(answer);
    if (calls.length === 0 && text.trim() === "") {
      yield { type: "error", error: { kind: "network", detail: "no answer in " + agentId + "'s terminal" } };
      return;
    }
    // Only the commands are trusted from a terminal screen; the text is shown as the agent's words.
    if (calls.length === 0) yield { type: "text-delta", text: text.trim().slice(-4_000) };
    for (const call of calls) yield { type: "tool-call", id: "pty_" + crypto.randomUUID().slice(0, 12), name: call.name, argsDelta: JSON.stringify(call.args) };
    yield { type: "finish", reason: calls.length > 0 ? "tool_use" : "stop" };
  } finally {
    // The tree ends first (Windows) and node-pty's console-list helper stays off: it printed "AttachConsole failed" because the
    // server has no console of its own (pty-kill.ts).
    quietPtyKill(pty);
    sandbox.dispose();
  }
}
