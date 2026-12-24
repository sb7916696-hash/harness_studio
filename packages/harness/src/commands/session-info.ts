/**
 * Text for the session-information slash commands (/status, /context, /usage,
 * /export, /hooks). Pure formatters over data the surface already has, so each
 * is unit-testable and the REPL, server and CLI can share them.
 */
import type { CanonicalMessage } from "@harness-studio/shared";
import { estimateTokens, historyCharCount } from "../context/budget.js";
import type { HookConfig } from "../hooks/events.js";

export interface StatusInfo {
  sessionId: string;
  version: string;
  provider: string;
  model: string;
  mode: string;
  cwd: string;
  trusted: boolean;
  settingsFiles: Array<{ scope: string; file: string; loaded: boolean }>;
  mcpServers: number;
  hooks: number;
  skills: number;
}

export function formatStatus(s: StatusInfo): string {
  return [
    "Harness-Studio " + s.version,
    "Session:    " + s.sessionId,
    "Model:      " + s.provider + "/" + s.model,
    "Mode:       " + s.mode,
    "Folder:     " + s.cwd + (s.trusted ? " (trusted)" : " (not trusted: its hooks, MCP servers and rules are off)"),
    "Hooks:      " + String(s.hooks) + "   MCP servers: " + String(s.mcpServers) + "   Skills: " + String(s.skills),
    "Settings:   " + (s.settingsFiles.filter((f) => f.loaded).map((f) => f.scope).join(", ") || "none loaded"),
  ].join("\n");
}

export interface ContextInfo {
  systemPrompt: string;
  toolSchemasChars: number;
  history: CanonicalMessage[];
  contextWindow: number;
  memoryFiles: string[];
}

/** `/context`: where the window is going, by category, with a bar. */
export function formatContext(c: ContextInfo): string {
  const system = estimateTokens(c.systemPrompt);
  const tools = Math.ceil(c.toolSchemasChars / 4);
  const history = Math.ceil(historyCharCount(c.history) / 4);
  const used = system + tools + history;
  const window = c.contextWindow > 0 ? c.contextWindow : 0;
  const pct = window > 0 ? Math.min(100, Math.round((used / window) * 100)) : 0;
  const filled = Math.round(pct / 5);
  const lines = [
    "Context usage" + (window > 0 ? ": ~" + String(used) + " of " + String(window) + " tokens (" + String(pct) + "%)" : ": ~" + String(used) + " tokens (window unknown)"),
    "[" + "#".repeat(filled) + ".".repeat(20 - filled) + "]",
    "  System prompt (incl. memory, skills list): ~" + String(system),
    "  Tool definitions:                          ~" + String(tools),
    "  Conversation (" + String(c.history.length) + " messages):               ~" + String(history),
  ];
  if (c.memoryFiles.length > 0) lines.push("Memory files: " + c.memoryFiles.join(", "));
  lines.push("Estimates use ~4 characters per token; /compact frees conversation space.");
  return lines.join("\n");
}

export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  model: string;
  inputCostPerMTok?: number;
  outputCostPerMTok?: number;
}

/** `/cost` and `/usage`: tokens, and dollars only when the model's price is known. */
export function formatUsage(u: UsageInfo): string {
  const lines = ["Tokens this session: " + String(u.inputTokens) + " in, " + String(u.outputTokens) + " out (" + u.model + ")."];
  if (u.inputCostPerMTok !== undefined && u.outputCostPerMTok !== undefined) {
    const usd = (u.inputTokens * u.inputCostPerMTok + u.outputTokens * u.outputCostPerMTok) / 1_000_000;
    lines.push("Estimated cost: $" + usd.toFixed(usd < 0.01 ? 4 : 2) + " (list price, last model used).");
  } else {
    lines.push("Cost: unknown, no price is listed for this model.");
  }
  return lines.join("\n");
}

/** `/export`: the conversation as Markdown. */
export function exportTranscript(history: CanonicalMessage[], title: string): string {
  const out = ["# " + title, ""];
  for (const m of history) {
    if (m.role === "system") continue;
    out.push("## " + (m.role === "user" ? "User" : "Assistant"), "");
    for (const b of m.blocks) {
      if (b.kind === "text") out.push(b.text, "");
      else if (b.kind === "tool_use") out.push("**Tool:** `" + b.toolName + "` " + "`" + JSON.stringify(b.input ?? {}).slice(0, 300) + "`", "");
      else if (b.kind === "tool_result") {
        const text = b.content.map((c) => (c.kind === "text" ? c.text : "[image]")).join("\n");
        out.push("<details><summary>Tool result" + (b.isError === true ? " (error)" : "") + "</summary>", "", "```", text.slice(0, 2000), "```", "", "</details>", "");
      }
    }
  }
  return out.join("\n");
}

/** `/hooks`: what is configured, by event. */
export function formatHooks(hooks: HookConfig[]): string {
  if (hooks.length === 0) return "No hooks configured. Add them under \"hooks\" in settings.json (folder hooks need `thevel trust`).";
  const byEvent = new Map<string, HookConfig[]>();
  for (const h of hooks) byEvent.set(h.event, [...(byEvent.get(h.event) ?? []), h]);
  const lines: string[] = [];
  for (const [event, list] of byEvent) {
    lines.push(event + ":");
    for (const h of list) {
      const what = h.url !== undefined ? "http " + h.url : h.prompt !== undefined ? (h.agent === true ? "agent" : "prompt") + " hook" : h.command;
      lines.push("  " + (h.matcher !== undefined ? "[" + h.matcher + "] " : "") + what + "  (" + String(h.timeout) + "s)");
    }
  }
  return lines.join("\n");
}

export const REVIEW_PROMPT = [
  "Review the current changes in this repository.",
  "Run `git status` and `git diff` (and `git diff --staged`) to see them, then read any file you need for context.",
  "Report real problems only: bugs, missing error handling, security issues, missing tests. Give file and line for each,",
  "say how serious it is, and suggest the fix. Do not edit files unless asked. If the diff is clean, say so.",
].join(" ");

export const SECURITY_REVIEW_PROMPT = [
  "Do a security review of the pending changes (git diff against the base branch or HEAD).",
  "Look for injection, unsafe deserialisation, path traversal, secrets in code, missing authorisation checks and unsafe shell use.",
  "Report each finding with file, line, severity and a concrete fix. Do not edit files unless asked.",
].join(" ");
