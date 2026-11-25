/** Help-text parsing (pure). Finds subcommands, flags (and whether they take a value), env vars and protocol mentions. */
import { stripAnsi } from "../text.js";

export interface FlagFact {
  flag: string;
  takesValue: boolean;
  /** The help line the flag was found on. */
  line: string;
}
export interface HelpFacts {
  subcommands: Map<string, string>; // name -> description
  flags: Map<string, FlagFact>;
  envVars: string[];
  mentions: { acp: boolean; mcp: boolean; ndjson: boolean; tty: boolean };
}

const SUB_LINE = /^\s{1,10}([a-z][\w-]*)(?:\s+(?:<[^>]+>|\[[^\]]+\]|\.\.\.))*(?:\s{2,}|\t)(\S.*)$/;
const FLAG_TOKEN = /(?:^|[\s,|(])(-{1,2}[a-zA-Z][\w-]*)(?:[= ](<[^>]+>|\[[^\]]+\]|[A-Z][A-Z_]{1,}))?/g;

export function parseHelp(raw: string): HelpFacts {
  const text = stripAnsi(raw);
  const subcommands = new Map<string, string>();
  const flags = new Map<string, FlagFact>();
  for (const line of text.split(/\r?\n/)) {
    const m = SUB_LINE.exec(line);
    if (m !== null && !line.trim().startsWith("-") && m[1] !== undefined && !/^(usage|options|example|examples|note)$/.test(m[1])) subcommands.set(m[1], m[2] ?? "");
    if (!/-{1,2}[a-zA-Z]/.test(line)) continue;
    FLAG_TOKEN.lastIndex = 0;
    let f: RegExpExecArray | null;
    while ((f = FLAG_TOKEN.exec(line)) !== null) {
      const flag = f[1]!;
      if (flag.length < 2) continue;
      const prev = flags.get(flag);
      flags.set(flag, { flag, takesValue: (prev?.takesValue ?? false) || f[2] !== undefined, line: prev?.line ?? line.trim() });
    }
  }
  // "usage: tool {a,b,c}" lists subcommands in braces
  const usage = /usage:[^\n]*\{([\w,|-]+)\}/i.exec(text);
  if (usage?.[1] !== undefined) for (const n of usage[1].split(/[,|]/)) if (/^[a-z][\w-]*$/.test(n) && !subcommands.has(n)) subcommands.set(n, "");
  const envVars = [...new Set(text.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/g) ?? [])];
  return {
    subcommands,
    flags,
    envVars,
    mentions: {
      acp: /agent client protocol|\bACP\b/i.test(text),
      mcp: /model context protocol|\bMCP\b/i.test(text),
      ndjson: /ndjson|jsonl|stream-json|json lines/i.test(text),
      tty: /interactive (repl|session|mode)|\brepl\b/i.test(text),
    },
  };
}
