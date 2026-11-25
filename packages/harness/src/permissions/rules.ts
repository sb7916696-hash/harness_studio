/**
 * Permission rule grammar (spec 3): `ToolName` or `ToolName(specifier)`.
 * Specifiers are matched against a tool-specific projection:
 *   - Bash(command-pattern): prefix `x:*` / fnmatch `*` / exact against the
 *     command's stages (split on `&&` `||` `;` `&` `|` and line breaks). Allow rules
 *     need EVERY stage to match and never match substitutions/redirections; deny and
 *     ask rules match when ANY stage does.
 *   - Path tools: multi-level glob against the (workspace-relative + absolute
 *     + basename) target; `**` crosses directories, `*` stays in a segment.
 *   - WebFetch(domain:...): hostname match (straight, `*.` prefix, `*` wildcard).
 *   - mcp__server__tool / mcp__server__*: name-level glob only.
 * Malformed rules are ignored by the caller with a warning (never crash).
 */
import path from "node:path";

export type Effect = "allow" | "ask" | "deny";

export interface Rule {
  toolPattern: string;
  effect: Effect;
  source: "builtin" | "user" | "project" | "local" | "session";
}

/** Parsed rule: tool part + optional specifier. */
export interface ParsedRule {
  rule: Rule;
  tool: string;
  specifier?: string;
}

/** Tools whose specifier is interpreted as a path glob. */
export const PATH_TOOLS = new Set([
  "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep",
]);

export function parseRule(rule: Rule): ParsedRule | null {
  const t = rule.toolPattern.trim();
  if (t.length === 0) return null;
  const open = t.indexOf("(");
  if (open === -1) {
    if (t.endsWith(")")) return null; // stray closer
    return { rule, tool: t, specifier: undefined };
  }
  if (!t.endsWith(")") || t.slice(0, open).trim().length === 0) return null;
  const tool = t.slice(0, open).trim();
  const specifier = t.slice(open + 1, t.length - 1).trim();
  if (tool.includes("(") || specifier.length === 0) return null;
  return { rule, tool, specifier };
}

/* ---------------- glob helpers ---------------- */

/** fnmatch-style: `*` and `?` match any character sequence (for Bash/domain/name). */
export function fnmatch(pattern: string, value: string): boolean {
  return new RegExp("^" + fnmatchSource(pattern) + "$", "s").test(value);
}

function fnmatchSource(pattern: string): string {
  return pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
}

/**
 * Multi-level path glob source: `**` crosses `/`, a lone `*` stays within a
 * path segment, `?` is one non-`/` char. Forward slashes only (callers
 * normalize).
 */
function pathGlobSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern.charAt(i);
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i++; // consume second star; also swallow one following slash if present
        if (pattern[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += /[.+^${}()|[\]\\]/.test(ch) ? "\\" + ch : ch;
    }
  }
  return out;
}

function pathGlobMatch(pattern: string, value: string): boolean {
  return new RegExp("^" + pathGlobSource(pattern) + "$", "s").test(value);
}

/* ---------------- bash specifier ---------------- */

/**
 * Splits a shell line into its simple commands. Operators `&&` `||` `;` `&` `|` and
 * line breaks separate stages. `unsafe` is true when the text holds something this
 * splitter cannot judge: command substitution (`$(`, backtick), process substitution,
 * a redirection, or an unbalanced quote. Quotes protect operators; `$(` and a backtick
 * stay live inside double quotes, as in a real shell.
 */
export function splitShellCommand(command: string): { segments: string[]; unsafe: boolean } {
  const segments: string[] = [];
  let cur = "";
  let unsafe = false;
  let quote: "'" | '"' | null = null;
  const flush = (): void => {
    const t = cur.trim();
    if (t.length > 0) segments.push(t);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    const next = command.charAt(i + 1);
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "`" || (ch === "$" && next === "(")) unsafe = true;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "`" || (ch === "$" && next === "(")) { unsafe = true; cur += ch; continue; }
    if ((ch === "<" || ch === ">") && next === "(") { unsafe = true; cur += ch; continue; }
    if (ch === "<" || ch === ">") { unsafe = true; cur += ch; continue; }
    if (ch === "&" || ch === "|") {
      if (next === ch) i++;
      flush();
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") { flush(); continue; }
    cur += ch;
  }
  if (quote !== null) unsafe = true;
  flush();
  return { segments, unsafe };
}

/**
 * Does a Bash rule specifier match this command?
 *  - "allow": EVERY stage must match, and a command the splitter cannot judge never matches (so it asks).
 *  - "deny" (also used for ask rules): ANY stage matching is enough, and a command that cannot be judged
 *    matches (so it is refused / asked rather than slipping past).
 */
export function bashSpecMatches(spec: string, command: string, mode: "allow" | "deny" = "allow"): boolean {
  const c = command.trim();
  const { segments, unsafe } = splitShellCommand(c);
  const segs = segments.length > 0 ? segments : [c];
  const one = (candidate: string): boolean => {
    if (spec.endsWith(":*")) {
      const prefix = spec.slice(0, -2).trim();
      return candidate === prefix || candidate.startsWith(prefix + " ");
    }
    if (spec.includes("*") || spec.includes("?")) return fnmatch(spec, candidate);
    return spec === candidate;
  };
  if (mode === "deny") {
    if (unsafe) return true;
    return segs.some(one);
  }
  if (spec === "*") return true; // an explicit allow-everything rule
  if (unsafe) return false;
  return segs.every(one);
}

/* ---------------- domain specifier ---------------- */

export function domainMatches(spec: string, host: string): boolean {
  const h = host.toLowerCase();
  const s = spec.toLowerCase();
  if (s === h) return true;
  if (s.startsWith("*.")) {
    const tail = s.slice(2);
    return h.endsWith("." + tail) || h === tail;
  }
  return fnmatch(s, h);
}

/* ---------------- projection ---------------- */

export interface RuleMatchInput {
  toolName: string;
  /** path tools: absolute file/dir target */
  targetPath?: string;
  /** Bash: full command */
  command?: string;
  /** WebFetch/WebSearch: hostname */
  domain?: string;
}

/** True when the rule's tool part matches the tool name (glob allowed for mcp__). */
export function ruleMatchesTool(pr: ParsedRule, toolName: string): boolean {
  if (pr.tool === toolName) return true;
  if (pr.tool.includes("*")) return fnmatch(pr.tool, toolName);
  return false;
}

/** Specifier-level match; a bare `ToolName` rule (no specifier) matches everything. */
export function ruleMatchesSpecifier(
  pr: ParsedRule,
  input: RuleMatchInput,
  workspaceRoot: string,
  bashMode: "allow" | "deny" = "allow",
): boolean {
  if (pr.specifier === undefined) return true;
  if (pr.tool === "Bash") return input.command !== undefined && bashSpecMatches(pr.specifier, input.command, bashMode);
  if (pr.tool.startsWith("WebFetch") || pr.tool.startsWith("WebSearch") || pr.tool.startsWith("WebCrawl")) {
    const rest = pr.specifier.startsWith("domain:") ? pr.specifier.slice("domain:".length) : pr.specifier;
    return input.domain !== undefined && domainMatches(rest, input.domain);
  }
  if (PATH_TOOLS.has(pr.tool) || pr.tool.startsWith("mcp__")) {
    if (input.targetPath === undefined) return false;
    return pathSpecMatches(pr.specifier, input.targetPath, workspaceRoot);
  }
  return false;
}

export function pathSpecMatches(spec: string, absPath: string, workspaceRoot: string): boolean {
  const norm = (p: string) => p.split("\\").join("/");
  const abs = norm(absPath);
  const base = path.basename(absPath);
  let rel = norm(path.relative(workspaceRoot, absPath));
  if (rel.startsWith("../") || rel === "..") rel = rel.slice(3); // outsideAnyway still matchable by **/name
  const candidates = abs.startsWith("/") || /^[A-Za-z]:/.test(abs)
    ? [rel, base, abs]
    : [rel, base, abs];
  return candidates.some((c) => pathGlobMatch(spec, c));
}
