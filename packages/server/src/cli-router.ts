/**
 * The router: every prompt goes to one CLI agent's model, picked for how hard the prompt is.
 *
 * No roles. The CLI agents found on this machine (OpenCode, Antigravity's agy, Codex, Freebuff,
 * any other in CLI_AGENTS) bring their models into the model pool by themselves; this rates each
 * prompt easy, medium or hard and sends it to the model that fits best, judged by tier, the
 * user's benchmark priors, whether it was tested, and how fast it answered. The chosen agent does
 * the work itself in the workspace, using its own login: no API key.
 *
 * Limits: when a model reports a limit, is busy, or fails, it is put on a cooldown and the same
 * task, with the recent conversation, goes to the next model. The user sees every hand-over.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CanonicalMessage } from "@harness-studio/shared";
import { killTree } from "@harness-studio/harness";
import type { HarnessModelRequest, ModelInfo, ProviderAdapter, ProviderAuthContext, ProviderEvent } from "@harness-studio/providers";
import { agentEnv, agentFile, CLI_AGENTS, type AgentAccess } from "./agents.js";
import type { ModelPool, PoolModel, Tier } from "./model-pool.js";

export type Difficulty = "easy" | "medium" | "hard";

export interface Rating {
  level: Difficulty;
  /** 0..1: how clear the rules were. */
  confidence: number;
  why: string[];
}

const HARD = /\b(architect\w*|design (?:a|the) system|refactor\w*|migrat\w*|race condition|deadlock|memory leak|concurren\w*|security audit|vulnerab\w*|performance (?:issue|problem)|optimi[sz]e\w*|from scratch|whole (?:project|app|codebase)|all (?:the )?files|end[- ]to[- ]end|production[- ]ready|full[- ]stack|e-?commerce|authentication|distributed|scal(?:e|able|ing))\b/i;
const MEDIUM = /\b(implement\w*|add (?:a |an )?(?:feature|endpoint|page|route|test)|write (?:a |the )?tests?|integrat\w*|build (?:a|an|the)|create (?:a|an|the)|fix (?:a|the) bug|debug\w*|api|component|module|function that|script that|parse|convert)\b/i;
const EASY = /\b(typo|rename|format\w*|comment\w*|docstring|readme|explain|what is|what does|how do i|summari[sz]e|translate|list|boilerplate|hello world|one[- ]liner|small change|quick)\b/i;

/** Rates a prompt from its words, size and shape. Free and instant: no model call. */
export function ratePrompt(prompt: string): Rating {
  const why: string[] = [];
  let score = 0;
  const words = prompt.trim().split(/\s+/).filter(Boolean).length;
  if (HARD.test(prompt)) {
    score += 3;
    why.push("asks for " + (HARD.exec(prompt)?.[0] ?? "a big change").toLowerCase());
  }
  if (MEDIUM.test(prompt)) {
    score += 1.5;
    why.push("asks to " + (MEDIUM.exec(prompt)?.[0] ?? "build something").toLowerCase());
  }
  if (EASY.test(prompt)) {
    score -= 1.5;
    why.push("small task (" + (EASY.exec(prompt)?.[0] ?? "").toLowerCase() + ")");
  }
  const files = (prompt.match(/[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|cs|cpp|c|rb|php|kt|swift|vue|svelte|html|css|sql|md|json|ya?ml)\b/g) ?? []).length;
  if (files >= 3) {
    score += 2;
    why.push(files + " files named");
  }
  if (/\n\s*at |Traceback|Exception|Error:|stack trace|failing test/i.test(prompt)) {
    score += 1;
    why.push("has an error or stack trace");
  }
  if (words > 120) {
    score += 1.5;
    why.push(words + " words long");
  } else if (words > 40) {
    score += 0.5;
  } else if (words < 8 && score <= 0) {
    score -= 1;
    why.push("short");
  }
  const level: Difficulty = score >= 3 ? "hard" : score >= 1 ? "medium" : "easy";
  // Near a boundary the rules are less sure.
  const edges = [1, 3];
  const distance = Math.min(...edges.map((e) => Math.abs(score - e)));
  return { level, confidence: Math.min(1, 0.4 + distance / 3), why: why.length > 0 ? why : ["nothing special asked"] };
}

const FIT: Record<Difficulty, Record<Tier, number>> = {
  hard: { strong: 30, balanced: 15, fast: 0 },
  medium: { strong: 15, balanced: 30, fast: 10 },
  easy: { strong: 0, balanced: 15, fast: 30 },
};

export interface Candidate {
  model: PoolModel;
  score: number;
  why: string;
}

export interface Decision {
  at: number;
  prompt: string;
  rating: Rating;
  picked: string | null;
  tried: Array<{ key: string; result: "answered" | "limit" | "busy" | "failed"; detail: string; ms: number }>;
}

interface Cooldown {
  until: number;
  reason: string;
}

const LIMIT = /usage limit|rate limit|quota|out of credits|credit balance|exceeded your|too many requests|\b429\b|limit reached|insufficient (?:credit|balance|funds)|payment required|\b402\b/i;
const BUSY = /\b503\b|no capacity|overloaded|high demand|temporarily unavailable|try again (?:in|later)/i;
const NOT_SIGNED_IN = /not logged in|please run \/login|log ?in required|unauthori[sz]ed|authentication (?:failed|required)/i;
 
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;

/** The recent conversation, so a model taking over (or a new turn) knows what came before. */
export function envelopeFor(messages: CanonicalMessage[], maxChars = 12_000): { task: string; prompt: string } {
  const texts = messages.map((m) => ({
    role: m.role,
    text: m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : b.kind === "tool_result" ? [] : [])).join("\n").trim(),
  })).filter((m) => m.text !== "");
  const last = [...texts].reverse().find((m) => m.role === "user");
  const prompt = last?.text ?? "";
  const earlier: string[] = [];
  let used = 0;
  for (const m of texts.slice(0, texts.lastIndexOf(last!)).reverse()) {
    const line = (m.role === "user" ? "User: " : "Assistant: ") + m.text.slice(0, 2000);
    if (used + line.length > maxChars) break;
    earlier.unshift(line);
    used += line.length;
  }
  const task = earlier.length === 0
    ? prompt
    : "Earlier in this conversation (for context; do not redo finished work):\n\n" + earlier.join("\n\n") + "\n\n---\n\nThe user's request now:\n\n" + prompt;
  return { task, prompt };
}

export class CliRouter {
  readonly decisions: Decision[] = [];
  private readonly cooldowns = new Map<string, Cooldown>();
  private readonly listeners = new Set<() => void>();
  /** The model that answered last, for the session's "now on" line. */
  lastKey: string | null = null;

  constructor(
    private readonly pool: ModelPool,
    private readonly hooks: {
      /** A benchmark prior for a model (0..100), when the user's benchmark file has one. */
      prior?: (agentId: string, modelId: string, level: Difficulty) => number | undefined;
      now?: () => number;
      run?: typeof runAgent;
    } = {},
  ) {}

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  /** Swaps how agents are run (tests use a stand-in). */
  setRunner(run: typeof runAgent): void {
    this.hooks.run = run;
  }

  cooldownOf(key: string): Cooldown | undefined {
    const c = this.cooldowns.get(key);
    if (c !== undefined && c.until <= this.now()) {
      this.cooldowns.delete(key);
      return undefined;
    }
    return c;
  }

  cooldownList(): Array<{ key: string; until: number; reason: string }> {
    return [...this.cooldowns.entries()].filter(([k]) => this.cooldownOf(k) !== undefined).map(([key, c]) => ({ key, ...c }));
  }

  clearCooldown(key: string): void {
    if (this.cooldowns.delete(key)) this.changed();
  }

  setCooldown(key: string, ms: number, reason: string): void {
    this.cooldowns.set(key, { until: this.now() + ms, reason });
    this.changed();
  }

  /** Every usable model on every agent, best first for this level. */
  rank(level: Difficulty): Candidate[] {
    const agents = this.pool.view().agents.map((a) => a.agentId);
    const out: Candidate[] = [];
    for (const agentId of agents) {
      for (const m of this.pool.usableModels(agentId, 40)) {
        if (this.cooldownOf(m.key) !== undefined) continue;
        const parts: string[] = [m.tier];
        let score = FIT[level][m.tier];
        const prior = this.hooks.prior?.(agentId, m.modelId, level);
        if (prior !== undefined) {
          score += (prior - 50) / 2;
          parts.push("benchmark " + Math.round(prior));
        }
        if (m.probe?.ok === true) {
          score += 8;
          parts.push("tested");
          // For easy prompts a quick answer matters most.
          if (level === "easy") score -= Math.min(15, m.probe.ms / 20_000);
        }
        if (m.tools === true) score += 2;
        if (this.pool.spendFirst(agentId)) {
          score += 100;
          parts.push("daily window open: used first");
        }
        out.push({ model: m, score, why: parts.join(", ") });
      }
    }
    return out.sort((a, b) => b.score - a.score);
  }

  /**
   * Runs one prompt: rates it, then tries the best models in turn until one answers. Text the
   * agent prints is passed on as it comes.
   */
  async *route(messages: CanonicalMessage[], cwd: string, access: AgentAccess, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const { task, prompt } = envelopeFor(messages);
    const rating = ratePrompt(prompt);
    const decision: Decision = { at: this.now(), prompt: prompt.slice(0, 200), rating, picked: null, tried: [] };
    this.decisions.push(decision);
    if (this.decisions.length > 50) this.decisions.splice(0, this.decisions.length - 50);
    const ranked = this.rank(rating.level);
    yield { type: "thinking-delta", text: "Router: " + rating.level + " (" + rating.why.join("; ") + "). " + (ranked.length === 0 ? "No CLI model is free right now." : "Candidates: " + ranked.slice(0, 4).map((c) => c.model.agentId + "/" + c.model.modelId).join(", ") + ".") + "\n" };
    if (ranked.length === 0) {
      const next = this.cooldownList().sort((a, b) => a.until - b.until)[0];
      yield { type: "error", error: { kind: "rate_limit", detail: "Every CLI model is on a limit or cooldown" + (next !== undefined ? "; the first is free again at " + new Date(next.until).toLocaleTimeString() + " (" + next.reason + ")" : "") + "." } as never };
      return;
    }
    for (const candidate of ranked.slice(0, 6)) {
      if (signal.aborted) return;
      const m = candidate.model;
      yield { type: "thinking-delta", text: "→ " + m.agentId + " · " + m.label + " (" + candidate.why + ")\n" };
      this.pool.noteUse(m.agentId);
      const started = this.now();
      let printed = "";
      let failure: { kind: "limit" | "busy" | "failed"; detail: string } | null = null;
      try {
        for await (const chunk of (this.hooks.run ?? runAgent)(m.agentId, m.modelId === "default" ? null : m.modelId, task, cwd, access, signal)) {
          if (chunk.type === "text") {
            printed += chunk.text;
            yield { type: "text-delta", text: chunk.text };
          } else if (chunk.type === "exit") {
            const all = printed + chunk.stderr;
            if (signal.aborted) return;
            if (NOT_SIGNED_IN.test(all)) failure = { kind: "failed", detail: "not signed in" };
            else if (LIMIT.test(all) && (chunk.code !== 0 || printed.trim().length < 400)) failure = { kind: "limit", detail: (LIMIT.exec(all)?.[0] ?? "limit") };
            else if (BUSY.test(all) && (chunk.code !== 0 || printed.trim() === "")) failure = { kind: "busy", detail: BUSY.exec(all)?.[0] ?? "busy" };
            else if (chunk.code !== 0 && printed.trim() === "") failure = { kind: "failed", detail: "exit " + chunk.code + ": " + chunk.stderr.replace(/\s+/g, " ").trim().slice(-200) };
            else if (printed.trim() === "") failure = { kind: "failed", detail: "no answer" };
          }
        }
      } catch (e) {
        failure = { kind: "failed", detail: (e as Error).message.slice(0, 200) };
      }
      const ms = this.now() - started;
      if (failure === null) {
        decision.picked = m.key;
        decision.tried.push({ key: m.key, result: "answered", detail: candidate.why, ms });
        this.lastKey = m.key;
        this.changed();
        yield { type: "finish", reason: "stop" };
        return;
      }
      decision.tried.push({ key: m.key, result: failure.kind, detail: failure.detail, ms });
      // A limit waits longest; busy and plain failures come back sooner.
      const wait = failure.kind === "limit" ? 60 * 60_000 : failure.kind === "busy" ? 5 * 60_000 : failure.detail === "not signed in" ? 6 * 60 * 60_000 : 15 * 60_000;
      this.setCooldown(m.key, wait, failure.kind + ": " + failure.detail);
      yield { type: "thinking-delta", text: "✗ " + m.agentId + " · " + m.label + ": " + failure.kind + " (" + failure.detail + "). Handing over to the next model…\n" };
      if (printed.trim() !== "") yield { type: "text-delta", text: "\n\n— " + m.label + " stopped (" + failure.kind + "); the next model carries on —\n\n" };
    }
    this.changed();
    yield { type: "error", error: { kind: "rate_limit", detail: "Every model tried hit a limit or failed: " + decision.tried.map((t) => t.key + " (" + t.result + ")").join(", ") } as never };
  }
}

export type AgentChunk = { type: "text"; text: string } | { type: "exit"; code: number | null; stderr: string };

/**
 * Runs a CLI agent headless on one model, in the workspace, and passes on what it prints.
 * The task goes in a file the agent is told to read, so nothing from it passes through a shell.
 */
export async function* runAgent(agentId: string, model: string | null, task: string, cwd: string, access: AgentAccess, signal: AbortSignal): AsyncGenerator<AgentChunk> {
  const def = CLI_AGENTS.find((d) => d.id === agentId);
  if (def === undefined) throw new Error("Unknown agent " + agentId);
  const file = await agentFile(def);
  if (file === null) throw new Error(def.name + " isn't installed");
  const dir = path.join(cwd, ".harness", "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const taskFile = path.join(dir, "task-" + Date.now().toString(36) + ".md");
  fs.writeFileSync(taskFile, task, "utf-8");
  const relative = path.relative(cwd, taskFile).replace(/\\/g, "/");
  const prompt = "Do the task described in the file " + relative + " in this folder. Read that file first. Then reply to the user directly with the result";
  const args = [...def.args(prompt, access, ""), ...(model !== null && def.modelArgs !== undefined ? def.modelArgs(model) : [])];
  const shell = /\.(cmd|bat)$/i.test(file);
  // Shell metacharacters matter only when cmd runs the command; a program started directly gets its arguments as they are.
  if (args.some((a) => /[\r\n\0]/.test(a)) || (shell && args.some((a) => /["%&|<>^]/.test(a)))) throw new Error("Refusing to pass shell characters to " + def.name);
  const q = (a: string) => (/\s/.test(a) ? '"' + a + '"' : a);
  const child = shell
    ? spawn([file, ...args].map(q).join(" "), { cwd, env: agentEnv(), windowsHide: true, shell: process.env.ComSpec ?? "cmd.exe", stdio: ["ignore", "pipe", "pipe"] })
    : spawn(file, args, { cwd, env: agentEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const stop = () => {
    if (child.pid !== undefined) void killTree(child.pid).catch(() => child.kill());
  };
  signal.addEventListener("abort", stop, { once: true });
  const queue: AgentChunk[] = [];
  let wake: (() => void) | null = null;
  let stderr = "";
  let done = false;
  const push = (c: AgentChunk) => {
    queue.push(c);
    wake?.();
  };
  child.stdout?.on("data", (d: Buffer) => push({ type: "text", text: d.toString().replace(ANSI, "") }));
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString().replace(ANSI, "");
    if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
  });
  child.on("error", (e) => {
    stderr += e.message;
  });
  child.on("close", (code) => {
    done = true;
    push({ type: "exit", code, stderr });
  });
  try {
    while (true) {
      while (queue.length > 0) {
        const c = queue.shift()!;
        yield c;
        if (c.type === "exit") return;
      }
      if (done && queue.length === 0) return;
      await new Promise<void>((r) => (wake = r));
      wake = null;
    }
  } finally {
    signal.removeEventListener("abort", stop);
    if (!done) stop();
    try {
      fs.rmSync(taskFile, { force: true });
    } catch { /* left for the OS */ }
  }
}

/** The router as a model the session can pick: "Universal Router · Auto". */
export class CliRouterAdapter implements ProviderAdapter {
  readonly id = "router" as never;
  readonly displayName = "Universal Router";
  readonly capabilities = { vision: false, thinking: true, tools: false, batch: false };

  constructor(private readonly router: CliRouter, private readonly cwd: string, private readonly access: () => AgentAccess) {}

  static model(): ModelInfo {
    return { provider: "router" as never, id: "auto", contextWindow: 200_000, maxOutputTokens: 0, supportsVision: false, supportsTools: false, supportsThinking: true, source: "config" } as ModelInfo;
  }

  async listModels(): Promise<ModelInfo[]> {
    return [CliRouterAdapter.model()];
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number }> {
    return { ok: true, latencyMs: 0 };
  }

  stream(req: HarnessModelRequest, _ctx: ProviderAuthContext, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    return this.router.route(req.messages, this.cwd, this.access(), signal);
  }
}
