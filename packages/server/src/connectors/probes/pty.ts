/** PTY sniff: start the program in a pseudo-terminal, watch for a prompt / bracketed paste / alt screen, then exit it at once. */
import { COOKBOOK } from "../cookbook.js";
import type { ConnectorDeps, ResolvedTarget } from "../types.js";
import { LOGIN_RE, stripAnsi } from "../text.js";
import { argsOf, commandOf } from "./basics.js";

export interface PtyProbe {
  available: boolean;
  isRepl: boolean;
  promptRegex: string | null;
  bracketedPaste: boolean;
  altScreen: boolean;
  usesAnsiColour: boolean;
  startupMs: number;
  loginText: boolean;
  sample: string;
  ms: number;
}

export async function probePty(t: ResolvedTarget, args: string[], deps: ConnectorDeps, opts: { timeoutMs: number }): Promise<PtyProbe> {
  const started = deps.now();
  const empty: PtyProbe = { available: false, isRepl: false, promptRegex: null, bracketedPaste: false, altScreen: false, usesAnsiColour: false, startupMs: 0, loginText: false, sample: "", ms: 0 };
  const p = await deps.pty(commandOf(t), argsOf(t, args), { cols: 100, rows: 30 });
  if (p === null) return empty;
  let raw = "";
  let lastData = deps.now();
  let exited = false;
  p.onData((d) => {
    raw += d;
    lastData = deps.now();
  });
  p.onExit(() => {
    exited = true;
  });
  const prompts = COOKBOOK.repl.promptRegexes.map((r) => new RegExp(r));
  let hit: RegExp | null = null;
  let startupMs = 0;
  let endedByItself = false;
  const end = started + opts.timeoutMs;
  try {
    while (deps.now() < end && !exited) {
      await deps.sleep(60);
      const clean = stripAnsi(raw).replace(/\s+$/, ""); // ConPTY pads the screen with blank rows after a prompt
      if (clean.trim() === "") continue;
      const found = prompts.find((r) => r.test(clean));
      if (found !== undefined && deps.now() - lastData >= 150) {
        hit = found;
        startupMs = deps.now() - started;
        break;
      }
      if (deps.now() - lastData >= COOKBOOK.repl.idleMs) {
        startupMs = deps.now() - started;
        break; // idle without a known prompt: still evidence of an interactive program
      }
    }
    // A program that printed something and ended by itself (usage error, "no prompt given") is not a REPL.
    endedByItself = exited;
    // The harmless exit sequence: Ctrl-D, then Ctrl-C twice, then kill (the finally block).
    if (!exited) {
      p.write("\u0004");
      await deps.sleep(150);
      p.write("\u0003");
      await deps.sleep(80);
      p.write("\u0003");
      for (let i = 0; i < 20 && !exited; i++) await deps.sleep(50);
    }
  } finally {
    p.kill();
  }
  const clean = stripAnsi(raw).replace(/\s+$/, ""); // ConPTY pads the screen with blank rows after a prompt
  return {
    available: true,
    // A known prompt means a REPL. Without one, a program that ended (by itself, or the moment we sent Ctrl-D: ConPTY reports exits late) printed a message, it did not wait for input.
    isRepl: hit !== null || (!endedByItself && !exited && clean.trim() !== "" && startupMs > 0),
    promptRegex: hit?.source ?? null,
    bracketedPaste: new RegExp(COOKBOOK.repl.bracketedPasteOn).test(raw),
    altScreen: new RegExp(COOKBOOK.repl.altScreen).test(raw),
    usesAnsiColour: /\u001b\[[0-9;]*m/.test(raw),
    startupMs,
    loginText: LOGIN_RE.test(clean),
    sample: clean.slice(0, 300),
    ms: deps.now() - started,
  };
}
