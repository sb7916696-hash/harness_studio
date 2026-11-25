/** Probes: --version, --help, subcommand help, bare invocation. Read-only, time-boxed, stdin closed. */
import type { ConnectorDeps, ExecResult, ResolvedTarget } from "../types.js";
import { stripAnsi, TTY_RE } from "../text.js";
import { parseHelp, type HelpFacts } from "./help-parse.js";

export const argsOf = (t: { baseArgs?: string[] }, args: string[]): string[] => [...(t.baseArgs ?? []), ...args];
export const commandOf = (t: ResolvedTarget): string => t.resolved ?? t.command;

export interface BasicsProbe {
  version: string | null;
  help: string;
  facts: HelpFacts;
  subHelp: Record<string, HelpFacts>;
  subHelpText: Record<string, string>;
  timedOut: string[];
  spawnError: string | null;
  /** Output of a bare run says it needs a terminal. */
  ttyRequired: boolean;
  ms: number;
}

const firstLine = (s: string) =>
  stripAnsi(s)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "") ?? "";
const VERSION_RE = /\bv?(\d+\.\d+(?:\.\d+)?(?:[-+.\w]*)?)/;

export async function probeBasics(t: ResolvedTarget, deps: ConnectorDeps, opts: { timeoutMs: number; subcommands: (facts: HelpFacts) => string[] }): Promise<BasicsProbe> {
  const started = deps.now();
  const run = (a: string[]): Promise<ExecResult> => deps.exec(commandOf(t), argsOf(t, a), { timeoutMs: opts.timeoutMs, stdin: "close" });
  const timedOut: string[] = [];
  let spawnError: string | null = null;
  const note = (name: string, r: ExecResult) => {
    if (r.timedOut) timedOut.push(name);
    if (r.spawnError !== undefined) spawnError = r.spawnError;
  };
  const [v, h] = await Promise.all([run(["--version"]), run(["--help"])]);
  note("--version", v);
  note("--help", h);
  let helpText = (h.stdout + "\n" + h.stderr).trim();
  if (helpText.length < 20 && !h.timedOut) {
    const [h2, h3] = await Promise.all([run(["-h"]), run(["help"])]);
    note("-h", h2);
    note("help", h3);
    helpText = [h2.stdout + h2.stderr, h3.stdout + h3.stderr].sort((a, b) => b.length - a.length)[0]!.trim();
  }
  const vText = stripAnsi(v.stdout + " " + v.stderr);
  const version = VERSION_RE.exec(firstLine(vText))?.[1] ?? VERSION_RE.exec(vText)?.[1] ?? null;
  const facts = parseHelp(helpText);
  const subs = opts.subcommands(facts).slice(0, 6);
  const subHelp: Record<string, HelpFacts> = {};
  const subHelpText: Record<string, string> = {};
  await Promise.all(
    subs.map(async (s) => {
      const r = await run([s, "--help"]);
      note(s + " --help", r);
      const txt = (r.stdout + "\n" + r.stderr).trim();
      subHelpText[s] = txt;
      subHelp[s] = parseHelp(txt);
    }),
  );
  // A bare run only when the help gave nothing usable: tells "needs a terminal" from "nothing at all".
  let ttyRequired = false;
  if (facts.flags.size === 0 && facts.subcommands.size === 0 && !h.timedOut) {
    const b = await run([]);
    note("bare", b);
    ttyRequired = TTY_RE.test(stripAnsi(b.stdout + b.stderr));
  }
  return { version, help: helpText, facts, subHelp, subHelpText, timedOut, spawnError, ttyRequired, ms: deps.now() - started };
}
