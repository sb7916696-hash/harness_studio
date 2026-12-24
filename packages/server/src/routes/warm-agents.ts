/**
 * Lazy loading for live agent sessions. A warm ACP session is a running process (memory, start-up time), so only what is
 * likely to be used is kept ready: the agent that answered last (or, without one, the router's first choice), and, when
 * that agent is close to a quota limit, the next one in the router's order as well. The sessions themselves belong to
 * router/acp-brain.ts (`keepAgentsReady`); this file only decides which agents to ask it for.
 */
import fs from "node:fs";
import path from "node:path";
import type { ServerContext } from "../context.js";
import { keepAgentsReady } from "../router/acp-brain.js";
import { estimateUsage, scopeSnapshots, USER_LIMITS_SUBJECT, type QuotaLedger, type UsageEstimate } from "../router/quota-policy.js";
import { DEFAULT_SAFETY_MARGIN_MS, MINUTE } from "../router/window-scheduler.js";

/** "Near" a limit: fewer than this many typical tasks are left. */
const NEAR_TASKS = 2;

/**
 * Why an agent is close to (or past) a limit, from what the ledger and the daily window really know; null when nothing
 * known says so. An unknown figure is never read as "near".
 */
export function nearLimit(
  who: { agentId: string; modelKey: string },
  sources: { quota: QuotaLedger; minutesLeft: (agentId: string) => number | null; windowStarted: (agentId: string) => boolean },
  now: number = Date.now(),
  estimate: UsageEstimate = estimateUsage("medium"),
): string | null {
  const snaps = scopeSnapshots(sources.quota, { appId: who.agentId, providerId: who.agentId, modelKey: who.modelKey }, now);
  if (sources.quota.known().some((k) => k.scope === "account" && k.subject === USER_LIMITS_SUBJECT)) snaps.push(sources.quota.snapshot("account", USER_LIMITS_SUBJECT, now));
  const needMs = NEAR_TASKS * estimate.minutes * MINUTE + DEFAULT_SAFETY_MARGIN_MS;
  for (const s of snaps) {
    const tag = s.scope + " " + s.subject;
    if (s.resetAt !== null && s.resetAt <= now) continue;
    if (s.exhausted) return tag + " is used up";
    if (s.remainingRequests !== null && s.remainingRequests < NEAR_TASKS * estimate.requests) return tag + " has " + s.remainingRequests + " requests left";
    if (s.remainingTokens !== null && s.remainingTokens < NEAR_TASKS * estimate.tokens) return tag + " has " + s.remainingTokens + " tokens left";
    if (s.windowMinutes !== null && s.windowStartedAt !== null && s.windowStartedAt + s.windowMinutes * MINUTE - now < needMs) return tag + " time window ends soon";
    if (s.sessionExpiresAt !== null && s.sessionExpiresAt - now < needMs) return tag + " session ends soon";
  }
  // The agent's daily time window (the model pool's), counted only once it has started.
  const left = sources.minutesLeft(who.agentId);
  if (left !== null && sources.windowStarted(who.agentId) && left * MINUTE < needMs) return who.agentId + " has " + left + " min of its daily window left";
  return null;
}

export interface WarmInput {
  /** Agents with a proved live-session (ACP) connection that are not resting. */
  live: string[];
  /** The agent that answered last, if any. */
  lastUsed: string | null;
  /** The router's order of agents for a typical task, best first. Asked only when needed. */
  ranked: () => Promise<string[]>;
  /** Why an agent is near a limit, or null. */
  near: (agentId: string) => string | null;
}

export interface WarmPlan {
  /** The agents to keep a session ready for: none, the current one, or the current one and the next fallback. */
  agents: string[];
  why: string[];
}

export async function planWarm(input: WarmInput): Promise<WarmPlan> {
  const live = new Set(input.live);
  if (live.size === 0) return { agents: [], why: ["no connected agent keeps a live session"] };
  let order: string[] | null = null;
  const ranked = async (): Promise<string[]> => (order ??= (await input.ranked()).filter((id) => live.has(id)));
  const used = input.lastUsed !== null && live.has(input.lastUsed) ? input.lastUsed : null;
  const current = used ?? (await ranked())[0] ?? null;
  if (current === null) return { agents: [], why: ["the router would not pick an agent with a live session now"] };
  const why = [current + (used !== null ? ": used last" : ": the router's first choice")];
  const reason = input.near(current);
  if (reason === null) return { agents: [current], why };
  const next = (await ranked()).find((id) => id !== current && input.near(id) === null) ?? null;
  if (next === null) return { agents: [current], why: [...why, "near a limit (" + reason + "), and no other agent is free to warm"] };
  return { agents: [current, next], why: [...why, next + ": warmed in advance, because " + reason] };
}

export interface WarmDeps {
  live: () => string[];
  /** `agent/model` of the last answer. */
  lastKey: () => string | null;
  /** Every agent id Harness-Studio knows a connection for (to tell an agent from a direct provider). */
  isAgent: (id: string) => boolean;
  ranked: () => Promise<string[]>;
  near: (agentId: string, modelKey: string | null) => string | null;
  /** The folder real tasks run in. */
  cwd: () => string;
  /** acp-brain's keepAgentsReady. */
  keep: (agentIds: string[], cwd: string) => void;
  /** Where the last used agent is remembered across restarts (null: memory only). */
  file: string | null;
  log?: (line: string) => void;
}

/** Re-plans when the router or a connection changes, and every minute; calls `keep` only when the plan changed. */
export class WarmKeeper {
  private remembered: string | null = null;
  private applied = "";
  private timer: NodeJS.Timeout | null = null;
  private soon: NodeJS.Timeout | null = null;
  private running: Promise<WarmPlan | null> = Promise.resolve(null);
  private stopped = false;
  private unsubscribe: Array<() => void> = [];

  constructor(private readonly deps: WarmDeps) {
    if (deps.file === null) return;
    try {
      const saved = JSON.parse(fs.readFileSync(deps.file, "utf8")) as { agentId?: unknown };
      if (typeof saved.agentId === "string") this.remembered = saved.agentId;
    } catch { /* nothing used yet */ }
  }

  private remember(agentId: string): void {
    if (this.remembered === agentId) return;
    this.remembered = agentId;
    if (this.deps.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.deps.file), { recursive: true });
      fs.writeFileSync(this.deps.file, JSON.stringify({ agentId }));
    } catch { /* kept in memory */ }
  }

  /** One planning pass; passes never overlap. */
  update(): Promise<WarmPlan | null> {
    this.running = this.running.then(async () => {
      if (this.stopped) return null;
      const key = this.deps.lastKey();
      const agentId = key?.split("/")[0] ?? null;
      if (agentId !== null && this.deps.isAgent(agentId)) this.remember(agentId);
      const plan = await planWarm({
        live: this.deps.live(),
        lastUsed: this.remembered,
        ranked: this.deps.ranked,
        near: (id) => this.deps.near(id, key !== null && id === agentId ? key : null),
      });
      const cwd = this.deps.cwd();
      const signature = plan.agents.length === 0 ? "" : cwd + "|" + plan.agents.join(",");
      if (!this.stopped && signature !== this.applied) {
        this.applied = signature;
        this.deps.keep(plan.agents, cwd);
        if (plan.agents.length > 0) this.deps.log?.("live session kept ready for " + plan.why.join("; "));
      }
      return plan;
    }).catch((e: unknown) => {
      this.deps.log?.("could not plan the live sessions: " + (e as Error).message);
      return null;
    });
    return this.running;
  }

  /** Plans shortly after a change (many changes in a row make one pass). */
  poke(delayMs = 500): void {
    if (this.stopped || this.soon !== null) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.update();
    }, delayMs);
    this.soon.unref();
  }

  start(changes: Array<(listener: () => void) => () => void>, intervalMs = 60_000): void {
    this.unsubscribe = changes.map((on) => on(() => this.poke()));
    this.timer = setInterval(() => void this.update(), intervalMs);
    this.timer.unref();
    void this.update();
  }

  stop(): void {
    this.stopped = true;
    for (const off of this.unsubscribe) off();
    if (this.timer !== null) clearInterval(this.timer);
    if (this.soon !== null) clearTimeout(this.soon);
    this.timer = this.soon = null;
  }
}

/** The keeper wired to a running server. */
export function warmKeeperFor(ctx: Omit<ServerContext, "app">, options: { file: string | null; log?: (line: string) => void; keep?: WarmDeps["keep"] }): WarmKeeper {
  return new WarmKeeper({
    live: () => ctx.connections.view()
      .filter((c) => c.state === "connected" && c.hasUsableQuota && c.transport === "CLI-ACP" && ctx.router.restOf(c.agentId + "/default") === undefined)
      .map((c) => c.agentId),
    lastKey: () => ctx.router.lastKey,
    isAgent: (id) => ctx.connections.view().some((c) => c.agentId === id),
    ranked: async () => [...new Set((await ctx.modelRouter.rank("medium", { conversation: true })).flatMap((c) => (c.kind === "cli-text" ? [c.agentId] : [])))],
    near: (agentId, modelKey) => nearLimit(
      { agentId, modelKey: modelKey ?? agentId + "/default" },
      { quota: ctx.quota, minutesLeft: (id) => ctx.modelPool.minutesLeft(id), windowStarted: (id) => ctx.modelPool.windowState(id)?.startedAt != null },
    ),
    cwd: () => ctx.workspace.path,
    keep: options.keep ?? keepAgentsReady,
    file: options.file,
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
}
