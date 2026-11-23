/**
 * The router picks a MODEL for each prompt; THE-VEL is the head and runs every tool.
 *
 * Candidates, best first for the prompt's level:
 *  1. direct models: every model THE-VEL can call itself (OpenCode Zen, OpenRouter, Groq,
 *     Gemini, local Ollama / LM Studio…), with real tool calls. Free and local first; paid ones
 *     only when the user allowed paid use. These do most of the work: fast and streaming.
 *  2. CLI models in text-command mode (agy, Codex, Claude Code): the agent only thinks, THE-VEL
 *     runs the commands it writes (cli-text.ts). Slower: every step is a CLI call.
 *  3. last resort: a CLI agent doing the whole task with its own tools (router.ts).
 *
 * A model keeps the prompt for all its steps. If it fails before saying anything (a limit, busy,
 * a dropped connection), it rests and the next model takes the same step with the whole
 * conversation, tool calls and results included.
 */
import type { HarnessModelRequest, ModelInfo, ProviderAdapter, ProviderAuthContext, ProviderEvent } from "@harness-studio/providers";
import { classifyUnavailable, describeUnavailable, type Unavailable } from "./availability.js";
import type { CanonicalMessage } from "@harness-studio/shared";
import { buildHandoff, hasWorkSoFar, renderHandoff, type TaskHandoff } from "@harness-studio/harness";
import { tierOf, type Tier } from "../model-pool.js";
import { fitFor, levelResolver, type Level, type LevelResult } from "./levels.js";
import { tieBreakByReliability } from "../outcomes/tiebreak.js";
import { cliTextStream, type CliLaunch, type Way } from "./cli-text.js";
import { supplyContext, taskNeedsOf } from "./bridge.js";
import type { ControlHub } from "./controls.js";
import type { DesktopManager } from "./desktop/desktop-agent.js";
import { chooseEffort } from "./effort.js";
import { purposeTitle } from "./purpose.js";
import { prepareApp, type ControlCandidate } from "./route-prep.js";
import { wayMayAct } from "./connect.js";
import { openCodeServerStream } from "./opencode-server.js";
import { acpBrainStream } from "./acp-brain.js";
import { mcpAgentStream } from "./mcp-agent.js";
import { ptyAgentStream } from "./pty-agent.js";
import { agentEnv } from "../agents.js";
import { describeChanges, diffSnapshot, takeSnapshot, type Snapshot } from "./snapshot.js";
import type { Connections } from "./connect.js";
import { namedFiles, taskBrief } from "./brief.js";
import { isConversation, ratePrompt, type Difficulty, type Rating } from "./rate.js";
import { analyzeTask, boundBrainRating, type TaskAnalysis } from "./task-analysis.js";
import { compareLevels } from "./levels.js";
import type { Router } from "./router.js";
import { DEFAULT_LIMITS, type RouterLimits } from "./settings.js";
import type { Runner } from "./transports.js";

export interface DirectModel {
  providerId: string;
  modelId: string;
  label: string;
  free: boolean;
  local: boolean;
  tools: boolean;
  contextWindow: number;
}

/** What a candidate costs the user: a local model, a free one, a signed-in account's allowance, or pay-per-use. */
export type CostClass = "local" | "free" | "login" | "paid" | "unknown";

/** The facts a candidate was ranked on, kept so ranking.ts can explain it (all optional: tests build bare candidates). */
export interface CandidateMeta {
  levelResult: LevelResult;
  /** Points the level's fit for the task earned (levels.ts LEVEL_FIT). */
  fit: number;
  cost: CostClass;
  /** Outcome-ledger reliability 0..1 (a tie-break only). */
  reliability?: number;
  /** Set on candidates listed with `includeResting`. */
  rest?: { until: number; reason: string; state?: string };
  /** The app whose time window applies, if it has one. */
  appId?: string | null;
}

export type ModelCandidate =
  | { kind: "direct"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; model: DirectModel; meta?: CandidateMeta }
  | { kind: "cli-text"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; agentId: string; modelId: string | null; way: Way; acts: boolean; meta?: CandidateMeta }
  | { kind: "desktop-text"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; appId: string; way: Way; newChat?: boolean; meta?: CandidateMeta }
  | { kind: "agent"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; meta?: CandidateMeta };

const costOfAccess = (a: string | undefined): CostClass => (a === "free" || a === "login" || a === "paid" ? a : "unknown");

/** A failure that isn't about availability (an empty or broken answer): this long before the next try. */
const FAILED_REST_MS = 10 * 60_000;

/** Who answers a candidate, and how it is reached: the honest label for the app and its records. */
function identityOf(c: ModelCandidate): { appId: string; modelId: string | null; transport: string } {
  if (c.kind === "direct") return { appId: c.model.providerId, modelId: c.model.modelId, transport: "API-KEY" };
  if (c.kind === "cli-text") return { appId: c.agentId, modelId: c.modelId, transport: c.way.transport ?? "CLI-HEADLESS" };
  if (c.kind === "desktop-text") return { appId: c.appId, modelId: null, transport: "DESKTOP" };
  const [agentId, ...rest] = c.key.replace(/#whole$/, "").split("/");
  return { appId: agentId!, modelId: rest.join("/") || null, transport: "CLI-AGENT (own tools)" };
}

export interface ModelSource {
  /** Every model THE-VEL can call itself, from the configured providers. */
  direct: () => Promise<DirectModel[]>;
  /** Paid direct models are used only when the user allowed it. */
  allowPaid: () => boolean;
  /** What the user lets the router spend (settings.ts). When given, it replaces `allowPaid`. */
  limits?: () => RouterLimits;
  /** Tokens providers reported today, and how many calls reported none (unknown is not zero). */
  tokensToday?: () => { tokens: number; unknownCalls: number };
}

/** Turns a direct model into something that can stream, the way the session resolves any provider. */
export type Resolve = (providerId: string, modelId: string) => Promise<{ adapter: ProviderAdapter; model: ModelInfo; auth: ProviderAuthContext }>;

export interface RouteState {
  /** This chat's own key: an agent's live ACP session belongs to one chat. */
  key: string;
  current: ModelCandidate | null;
  queue: ModelCandidate[];
  rating: Rating | null;
  /** The section of THE-VEL's system prompt written for the prompt in progress (brief.ts). */
  brief?: string;
  /** The prompt in progress is small talk: answered on the fast path, with no tools sent. */
  conversation?: boolean;
  /** Work done earlier in this prompt by a model that then gave out, for the next model to continue from. */
  handoffNote?: string;
  /** Saves the handoff (the session's store), when the session has one. */
  recordHandoff?: (handoff: TaskHandoff) => void;
  /** Tokens reported so far for the prompt in progress, against the user's per-task limit. */
  taskTokens?: number;
  /** How long the task in progress is expected to take, in minutes (the caller's input; the level's default otherwise). */
  estimatedTaskMinutes?: number;
  /** Why the last model refused the request as too large, when one did. */
  contextFailure?: string;
  /** The structured analysis of the prompt in progress (task-analysis.ts): class, minimum level, critical, capabilities. */
  analysis?: TaskAnalysis;
  /** The purpose title of the prompt in progress (router/purpose.ts); it names the session in the app. */
  title?: string;
  /** What the control prepared for each CLI candidate of the prompt in progress, so later steps do not prepare again. */
  prepared?: Map<string, CliPrep>;
  resolve: Resolve;
}

/** What preparing a CLI candidate produced: launch arguments (session name, verified model and effort), bridge context and notes. */
export interface CliPrep {
  launch?: CliLaunch;
  /** The files block THE-VEL supplies because the app cannot reach the files itself. */
  context?: string;
  notes: string[];
}

/** What the router tells the control about the prompt in progress. */
export interface CliRoute {
  title: string;
  level: Difficulty;
  prompt: string;
  /** The first step of the prompt (the notes are said once). */
  first: boolean;
  /** Small talk: nothing is prepared. */
  chat: boolean;
}

/** What the routing brain may say about a prompt (openclaw/service.ts BrainAdvice). */
export interface BrainAdviceLike {
  rating?: Rating;
  preferApp?: string;
  note: string;
}
export type BrainHook = (input: { prompt: string; rating: Rating; queue: ModelCandidate[] }) => Promise<BrainAdviceLike | null>;

/** The newest message is the user's own words (a new prompt), not tool results. */
function isNewPrompt(messages: CanonicalMessage[]): boolean {
  const last = messages.at(-1);
  return last !== undefined && last.role === "user" && last.blocks.some((b) => b.kind === "text") && !last.blocks.some((b) => b.kind === "tool_result");
}

function lastUserText(messages: CanonicalMessage[]): string {
  for (const m of [...messages].reverse()) {
    if (m.role !== "user") continue;
    const text = m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n").trim();
    if (text !== "") return text;
  }
  return "";
}

/** Parameter count in billions from a name like "lfm-3-1.7b" or "Xing4.0 29B A4B" (total, not active). */
export function paramsB(name: string): number | null {
  const sizes = [...name.matchAll(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/gi)].map((x) => Number(x[1]));
  return sizes.length === 0 ? null : Math.max(...sizes);
}

export class ModelRouter {
  private source: ModelSource | null = null;
  private cliRun: Runner | undefined;
  private connections: Connections | null = null;
  /** Whether an agent may edit the project with its own tools ("Require harness-owned writes"). */
  private policy: { mayActDirectly(agentId: string): boolean } = { mayActDirectly: () => false };
  /** Desktop chat apps the user allowed and connected (router/desktop): candidates like any other model. */
  private desktop: DesktopManager | null = null;
  /** One AppControl per app (control.ts): names the session, selects and verifies the model and effort, plans the bridge. */
  private controls: ControlHub | null = null;
  private brain: BrainHook | null = null;

  constructor(private readonly router: Router) {}

  /** Why each model was left out of the last ranking, by reason. */
  private rejections = new Map<string, string[]>();
  /** Models of one provider whose quota ran out recently: a second one means the account's is gone. */
  private readonly quotaHits = new Map<string, Map<string, number>>();

  setSource(source: ModelSource): void {
    this.source = source;
  }

  /** What the user allows to be spent; paid use is off unless the source says otherwise. */
  private limits(): RouterLimits {
    if (this.source?.limits !== undefined) return this.source.limits();
    return { ...DEFAULT_LIMITS, allowPaid: this.source?.allowPaid() ?? false };
  }

  /** The user's token limits, checked before each call. Null: go on. Unknown token counts count as nothing. */
  private spendLimitReached(state: RouteState): string | null {
    const limits = this.limits();
    if (limits.maxTokensPerTask !== null && (state.taskTokens ?? 0) >= limits.maxTokensPerTask) {
      return "Stopped: this task has used " + (state.taskTokens ?? 0).toLocaleString() + " reported tokens, over its limit of " + limits.maxTokensPerTask.toLocaleString() + ". Raise the limit in the router settings to continue.";
    }
    if (limits.maxTokensPerDay !== null && this.source?.tokensToday !== undefined) {
      const today = this.source.tokensToday();
      if (today.tokens >= limits.maxTokensPerDay) {
        return "Stopped: " + today.tokens.toLocaleString() + " reported tokens were used today, over the daily limit of " + limits.maxTokensPerDay.toLocaleString() + (today.unknownCalls > 0 ? " (" + today.unknownCalls + " call(s) reported no tokens and are not counted)" : "") + ". Raise the limit in the router settings to continue.";
      }
    }
    return null;
  }

  /** "reason (n): a, b, c" per reason, for the message that says why nothing could take the task. */
  describeRejections(): string {
    return [...this.rejections.entries()]
      .map(([why, who]) => why + " (" + who.length + "): " + who.slice(0, 4).join(", ") + (who.length > 4 ? ", …" : ""))
      .slice(0, 8)
      .join("; ");
  }

  /**
   * Records that a model of a provider hit its quota. The first one is taken as that model's own
   * limit; a second, different model of the same provider within ten minutes means the allowance
   * belongs to the account, and the whole provider rests (so each remaining model isn't tried to find out).
   */
  private quotaIsAccountWide(providerId: string, modelKey: string): boolean {
    const hits = this.quotaHits.get(providerId) ?? new Map<string, number>();
    const now = Date.now();
    for (const [k, at] of hits) if (now - at > 10 * 60_000) hits.delete(k);
    hits.set(modelKey, now);
    this.quotaHits.set(providerId, hits);
    return hits.size >= 2;
  }

  /** The ways THE-VEL found to reach each CLI agent as a model (connect.ts). */
  setConnections(connections: Connections): void {
    this.connections = connections;
  }

  setPolicy(policy: { mayActDirectly(agentId: string): boolean }): void {
    this.policy = policy;
  }

  /** The desktop apps manager; null: none. Building the router starts nothing: an app is driven only when it was allowed and connected. */
  setDesktop(desktop: DesktopManager | null): void {
    this.desktop = desktop;
  }

  setControls(controls: ControlHub | null): void {
    this.controls = controls;
  }

  /** The routing brain (OpenClaw): advises on a prompt's level and the application the user named; never blocks. */
  setBrain(brain: BrainHook | null): void {
    this.brain = brain;
  }

  /** What the control last read of an app (instant; null when nothing was read yet). Feeds the ranking explanation. */
  controlSnapshot(appId: string): ReturnType<ControlHub["peek"]> {
    return this.controls?.peek(appId) ?? null;
  }

  /** Reads an app's control in the background, so the next ranking view has its models and capabilities. */
  warmControl(appId: string): void {
    void this.controls?.ensure(appId).catch(() => undefined);
  }

  /** Whether the user lets an agent edit files itself (for the explanation's bridge plan). */
  mayActDirectly(agentId: string): boolean {
    return this.policy.mayActDirectly(agentId);
  }

  /** Replaces how CLI agents are run in text-command mode (tests). */
  setCliRunner(run: Runner): void {
    this.cliRun = run;
  }

  /**
   * Every model for this level, best first. The score is the model's level fit for the task (levels.ts LEVEL_FIT)
   * plus its kind's bonus and the spreading penalty; reliability only orders equal scores. With `includeResting`,
   * models that are resting are listed after the rest, each marked in `meta.rest` (for the ranking explanation).
   */
  async rank(level: Difficulty, opts: { conversation?: boolean; estimatedTaskMinutes?: number; includeResting?: boolean } = {}): Promise<ModelCandidate[]> {
    const out: ModelCandidate[] = [];
    const rested: ModelCandidate[] = [];
    const keep = (c: ModelCandidate, rest: { until: number; reason: string; state?: string } | undefined): void => {
      if (rest === undefined) out.push(c);
      else if (opts.includeResting === true) rested.push({ ...c, meta: { ...c.meta!, rest } });
    };
    const restInfo = (r: ReturnType<Router["restOf"]>) => (r === undefined ? undefined : { until: r.until, reason: r.reason, ...(r.state !== undefined ? { state: r.state } : {}) });
    // Why each model was left out, by reason: the user is told when nothing can take the task.
    const rejected = new Map<string, string[]>();
    const reject = (why: string, who: string): void => {
      rejected.set(why, [...(rejected.get(why) ?? []), who]);
    };
    this.rejections = rejected;
    const limits = this.limits();
    if (this.source !== null) {
      let direct: DirectModel[] = [];
      try {
        direct = await this.source.direct();
      } catch { /* a provider list that failed leaves the others */ }
      for (const m of direct) {
        const name = m.providerId + "/" + m.modelId;
        if (!m.tools) {
          reject("no tool calling", name);
          continue;
        }
        if (limits.localOnly && !m.local) {
          reject("local-only mode is on", name);
          continue;
        }
        if (!m.free && !m.local && !limits.allowPaid) {
          reject("paid, and paid use is off", name);
          continue;
        }
        const key = name;
        const resting = this.router.restOf(key);
        if (resting !== undefined) {
          reject("resting until " + new Date(resting.until).toLocaleTimeString() + " (" + (resting.state ?? "failed") + ")", name);
          if (opts.includeResting !== true) continue;
        }
        const tier = tierOf(m.modelId, m.label);
        const lv = levelResolver.resolve({ key, modelId: m.modelId, legacyTier: tier, contextWindow: m.contextWindow, local: m.local, free: m.free });
        const fit = fitFor(level, lv.level);
        let score = fit + 20; // direct models: fast, real tool calls
        const parts = [tier, m.local ? "local" : m.free ? "free" : "paid"];
        // Very small models (under ~7B) rarely manage tool calls; keep them behind the rest.
        const size = paramsB(m.modelId + " " + m.label);
        if (size !== null && size < 7) {
          score -= 25;
          parts.push(size + "B: small for tool use");
        }
        const recent = this.router.recentUse(m.providerId);
        if (recent > 0) {
          score -= recent * 4;
          parts.push(m.providerId + " used " + recent + "× lately");
        }
        keep({ kind: "direct", key, label: m.providerId + " · " + m.label, tier, level: lv.level, score, why: parts.join(", "), model: m, meta: { levelResult: lv, fit, cost: m.local ? "local" : m.free ? "free" : "paid", appId: null } }, restInfo(resting));
      }
    }
    // CLI models as plain thinkers.
    // Small talk never starts the agent scan: an agent already proved connected is enough.
    const agents = opts.conversation === true ? null : await this.router.installed();
    for (const agent of this.router.poolAgents()) {
      // Only agents THE-VEL has connected itself: it found a way their help allows and saw it work.
      const way = this.connections?.wayFor(agent.agentId) ?? null;
      if (limits.localOnly) {
        reject("local-only mode is on", agent.name);
        continue;
      }
      if (way === null || (agents !== null && !agents.some((a) => a.id === agent.agentId && a.ready))) {
        reject("not connected (no proved way in)", agent.name);
        continue;
      }
      // A way with no read-only mode lets the agent edit files itself: only with the user's say-so.
      const acts = wayMayAct(way);
      if (acts && !this.policy.mayActDirectly(agent.agentId)) {
        reject("would edit files itself, and direct file access is off", agent.name);
        continue;
      }
      // The proof answered with the agent's own default model (agy: its listed Gemini models gave
      // empty answers): that is the candidate, ranked as its best tier.
      if (way.model === null && way.transport !== "LOCAL-HTTP") {
        const key = agent.agentId + "/default";
        const defaultRest = this.router.restOf(key);
        if (defaultRest !== undefined) reject("resting until " + new Date(defaultRest.until).toLocaleTimeString() + " (" + (defaultRest.state ?? "failed") + ")", agent.name);
        if (defaultRest === undefined || opts.includeResting === true) {
          const recent = this.router.recentUse(agent.agentId);
          const lv = levelResolver.resolve({ key, modelId: "default", legacyTier: "balanced" });
          const fit = fitFor(level, lv.level);
          keep({ kind: "cli-text", key, label: agent.name + " · its default model", tier: "balanced", level: lv.level, score: fit + 10 - recent * 4, why: "the model " + agent.name + " was proved with on this start" + (acts ? "; may also edit files itself: snapshot first" : "; THE-VEL runs its commands"), agentId: agent.agentId, modelId: null, way, acts, meta: { levelResult: lv, fit, cost: "unknown", appId: agent.agentId } }, restInfo(defaultRest));
        }
        continue;
      }
      for (const m of this.router.poolModels(agent.agentId)) {
        const modelRest = this.router.restOf(m.key);
        if (modelRest !== undefined) {
          reject("resting until " + new Date(modelRest.until).toLocaleTimeString() + " (" + (modelRest.state ?? "failed") + ")", agent.name + "/" + m.modelId);
          if (opts.includeResting !== true) continue;
        }
        // Through OpenCode's server only its own Zen models: its google / openrouter / groq models
        // run on the user's API keys, which the router doesn't use.
        // Through OpenCode's server: its free models (Zen, and the free ones on the user's own keys).
        if (way.transport === "LOCAL-HTTP" && m.access !== "free") continue;
        // The model the proof answered with goes first.
        const lv = levelResolver.resolve({ key: m.key, modelId: m.modelId, legacyTier: m.tier, contextWindow: m.contextWindow, free: m.access === "free" });
        const fit = fitFor(level, lv.level);
        let score = fit + (way.model === m.modelId ? 10 : 0);
        const recent = this.router.recentUse(agent.agentId);
        score -= recent * 4;
        keep({ kind: "cli-text", key: m.key, label: agent.name + " · " + m.label, tier: m.tier, level: lv.level, score, why: m.tier + ", " + agent.name + (acts ? " (may also edit files itself: snapshot first)" : " (THE-VEL runs its commands)"), agentId: agent.agentId, modelId: m.modelId === "default" ? null : m.modelId, way, acts, meta: { levelResult: lv, fit, cost: costOfAccess(m.access), appId: agent.agentId } }, restInfo(modelRest));
      }
    }
    // Desktop chat apps: allowed by the user and connected (a profile that round-tripped). Their model is whatever the app is set to.
    if (this.desktop !== null) {
      for (const d of this.desktop.readyApps()) {
        if (limits.localOnly) {
          reject("local-only mode is on", d.name);
          continue;
        }
        const key = d.id + "/chat";
        const deskRest = this.router.restOf(key);
        if (deskRest !== undefined) reject("resting until " + new Date(deskRest.until).toLocaleTimeString() + " (" + (deskRest.state ?? "failed") + ")", d.name);
        if (deskRest !== undefined && opts.includeResting !== true) continue;
        const lv = levelResolver.resolve({ key, modelId: d.id + "-desktop", legacyTier: "balanced" });
        const fit = fitFor(level, lv.level);
        const recent = this.router.recentUse(d.id);
        keep({ kind: "desktop-text", key, label: d.name + " · chat", tier: "balanced", level: lv.level, score: fit + 5 - recent * 4, why: "the " + d.name + " desktop app, driven through its window; THE-VEL runs its commands", appId: d.id, way: { args: [], inline: false, structured: false, transport: "DESKTOP" }, meta: { levelResult: lv, fit, cost: "login", appId: d.id } }, restInfo(deskRest));
      }
    }
    out.sort((a, b) => b.score - a.score);
    // Equal policy scores are ordered by the outcome ledger's reliability, and by nothing else.
    const ordered = this.tieBreak(out, level);
    // Last resort: an agent doing the whole task itself, only if the user let it edit files.
    if (opts.conversation !== true && !limits.localOnly) {
      for (const c of this.router.rank(level).filter((r) => this.policy.mayActDirectly(r.model.agentId)).slice(0, 3)) {
        const lv = c.level ?? this.router.levelOfModel(c.model);
        ordered.push({ kind: "agent", key: c.model.key + "#whole", label: c.model.agentId + " · " + c.model.label + " (whole task)", tier: c.model.tier, level: lv.level, score: -100, why: "last resort: the agent does the whole task with its own tools", meta: { levelResult: lv, fit: fitFor(level, lv.level), cost: costOfAccess(c.model.access), appId: c.model.agentId } });
      }
    }
    const live = this.withWindows(ordered, level, opts.estimatedTaskMinutes);
    return [...live, ...rested.sort((a, b) => b.score - a.score)];
  }

  /** Reliability from the outcome ledger orders candidates whose policy scores are equal; the value is kept for the explanation. */
  private tieBreak(sorted: ModelCandidate[], level: Difficulty): ModelCandidate[] {
    const rel = (c: ModelCandidate): number | undefined => {
      const id = identityOf(c);
      return c.kind === "agent" ? undefined : this.router.reliabilityOf(id.appId, id.modelId ?? "default", level);
    };
    const ordered = tieBreakByReliability(sorted, (c) => c.score, rel);
    return ordered.map((c) => {
      const r = rel(c);
      return r === undefined || c.meta === undefined ? c : { ...c, meta: { ...c.meta, reliability: r } };
    });
  }

  /** The app a candidate belongs to, when it is an agent (only agents have time windows). */
  private agentOf(c: ModelCandidate): string | null {
    return c.kind === "direct" ? null : identityOf(c).appId;
  }

  /** Open time windows first (soonest end, then the same app as last time); everything else in its order. */
  private withWindows(out: ModelCandidate[], level: Difficulty, estimated?: number): ModelCandidate[] {
    return this.router.orderByWindows(out, (c) => ({ id: c.key, appId: this.agentOf(c) }), level, estimated).map(({ item, note }) => (note === "" ? item : { ...item, why: item.why + "; " + note }));
  }

  /** The model chosen for the prompt in progress, per session loop. */
  stream(state: RouteState, req: HarnessModelRequest, cwd: string, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    return this.run(state, req, cwd, signal);
  }

  private async *run(state: RouteState, req: HarnessModelRequest, cwd: string, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    if (isNewPrompt(req.messages) || state.current === null) {
      // Fast path: small talk doesn't wait for the agents to be prepared, scan anything, get a
      // task brief or carry THE-VEL's tool schemas.
      const chat = isNewPrompt(req.messages) && isConversation(lastUserText(req.messages));
      state.conversation = chat;
      if (!chat) {
        const step = this.router.preparationStep();
        if (step !== null) yield { type: "thinking-delta", text: "Getting the models on this device ready: " + step + "…\n" };
        await this.router.waitUntilReady();
      }
      const prompt = lastUserText(req.messages);
      let rating: Rating = chat ? { level: "easy", confidence: 1, why: ["conversation: fast path, no tools sent"] } : ratePrompt(prompt);
      delete state.handoffNote;
      delete state.contextFailure;
      if (chat) delete state.analysis;
      else state.analysis = analyzeTask(prompt);
      delete state.prepared;
      state.taskTokens = 0;
      const rankFor = (level: Difficulty) => this.rank(level, { conversation: chat, ...(state.estimatedTaskMinutes !== undefined ? { estimatedTaskMinutes: state.estimatedTaskMinutes } : {}) });
      state.queue = await rankFor(rating.level);
      // The routing brain (OpenClaw) may advise: a different level, or the application the user named. It never blocks and never decides alone.
      let brainNote = "";
      if (!chat && this.brain !== null) {
        let advice: BrainAdviceLike | null = null;
        try {
          advice = await this.brain({ prompt, rating, queue: state.queue });
        } catch { /* the rules answer */ }
        if (advice !== null) {
          brainNote = advice.note;
          // The rules stay authoritative: the brain's level counts only inside fixed bounds (task-analysis.ts boundBrainRating).
          if (advice.rating !== undefined && advice.rating.level !== rating.level) {
            const bounded = boundBrainRating(rating, state.analysis ?? analyzeTask(prompt), { level: advice.rating.level, confidence: advice.rating.confidence });
            if (bounded.accepted) {
              rating = advice.rating;
              state.queue = await rankFor(rating.level);
            } else if (bounded.note !== "") brainNote = (brainNote !== "" ? brainNote + "; " : "") + bounded.note;
          }
          if (advice.preferApp !== undefined) {
            const app = advice.preferApp;
            state.queue = [...state.queue.filter((q) => identityOf(q).appId === app), ...state.queue.filter((q) => identityOf(q).appId !== app)];
          }
        }
      }
      state.rating = rating;
      // Honest about quality: when nothing in the queue reaches the task's minimum level, say so (the existing policy still tries the best).
      if (!chat && state.analysis !== undefined && state.queue.length > 0 && state.queue.every((q) => compareLevels(q.level, state.analysis!.minLevel) < 0)) {
        yield { type: "thinking-delta", text: "Quality: no connected model reaches the minimum level (" + state.analysis.minLevel + ") for this " + state.analysis.complexity + " task" + (state.analysis.critical ? " (critical)" : "") + "; the best available is " + state.queue[0]!.label + " (level " + state.queue[0]!.level + "). Check its result carefully.\n" };
      }
      if (chat) {
        delete state.brief;
        delete state.title;
      } else {
        state.brief = taskBrief(prompt, rating);
        state.title = purposeTitle(prompt);
      }
      state.current = null;
      this.router.startDecision(prompt, rating, state.title);
      if (brainNote !== "") yield { type: "thinking-delta", text: brainNote + "\n" };
      yield { type: "thinking-delta", text: "Router: " + rating.level + " (" + rating.why.join("; ") + "). " + (state.queue.length === 0 ? "No model can take this right now: " + (this.describeRejections() || "none is connected") + "." : "Best: " + state.queue.slice(0, 3).map((c) => c.label).join(", ") + ".") + "\n" };
    }
    while (true) {
      // The user's token limits stop the work before another call is made, not after.
      const stop = this.spendLimitReached(state);
      if (stop !== null) {
        yield { type: "error", error: { kind: "invalid_request", detail: stop } };
        return;
      }
      // A time window about to end: save the task and hand it over now, instead of failing at the end.
      if (state.current !== null && state.conversation !== true) {
        const appId = this.agentOf(state.current);
        const due = appId === null ? null : this.router.checkpointDue(appId);
        if (appId !== null && due !== null && due.due) {
          const left = due.remainingMs === null ? "no time" : Math.max(0, Math.round(due.remainingMs / 60_000)) + " min";
          const reason = "its time window ends in " + left;
          yield { type: "thinking-delta", text: "⏱ " + state.current.label + ": " + reason + ". Saving progress and handing over…\n" };
          this.noteHandoff(state, req, cwd, identityOf(state.current), reason);
          this.router.rest(appId + "/*", Math.max(60_000, due.restMs), "time window used (" + reason + ")");
          state.current = null;
          state.queue = await this.rank(state.rating?.level ?? "medium", { ...(state.estimatedTaskMinutes !== undefined ? { estimatedTaskMinutes: state.estimatedTaskMinutes } : {}) });
        }
      }
      // A model whose provider was set aside meanwhile (e.g. OpenRouter's daily allowance used up
      // by the model before it) is skipped, not tried again (2026-11-09: 8 tries after the first).
      while (state.current === null && state.queue.length > 0 && this.router.restOf(state.queue[0]!.key) !== undefined) state.queue.shift();
      const c = state.current ?? state.queue.shift();
      if (c === undefined) {
        // Too big for every model that was tried: say so in the words the loop reads, so it can shrink the request.
        if (state.contextFailure !== undefined) {
          yield { type: "error", error: { kind: "context_overflow", detail: "Every model that could take this refused it as too large (" + state.contextFailure + ")" } };
          return;
        }
        const resting = this.router.resting().slice(0, 3).map((r) => r.key + " (" + r.reason + ")").join(", ");
        const because = this.describeRejections();
        yield { type: "error", error: { kind: "invalid_request", detail: "No model can take this step. " + (resting !== "" ? "Resting after a limit or failure: " + resting + ". " : "") + (because !== "" ? "Left out: " + because + "." : "") } };
        return;
      }
      if (state.current === null) yield { type: "thinking-delta", text: "→ " + c.label + " (" + c.why + ")\n" };
      const started = Date.now();
      let emitted = false;
      let failure: (Unavailable & { failed?: false }) | { failed: true; reason: string } | null = null;
      const who = identityOf(c);
      // Who is answering, so the reply and its tokens are recorded under the real app and model.
      yield { type: "answered-by", ...who };
      // The first real prompt starts the app's time window, if it has one; it is also the app to stay on.
      if (c.kind !== "direct") this.router.noteWindowUse(who.appId);
      const guard: GuardRef = {};
      try {
        // THE-VEL's own system prompt, plus the part written for this prompt, for whichever model.
        // The brief goes with the user's prompt, not into the system prompt: the system prompt and
        // tools must stay byte-for-byte the same between calls, or provider prompt caching misses.
        // A CLI app is prepared by its control: a session named after the purpose, the verified model and effort, the bridge's context.
        let prep: CliPrep | null = null;
        if (c.kind === "cli-text" && this.controls !== null && state.conversation !== true && state.title !== undefined) {
          const kept = state.prepared?.get(c.key);
          if (kept !== undefined) prep = kept;
          else {
            const done = await this.prepareCli(c, { title: state.title, level: state.rating?.level ?? "medium", prompt: lastUserText(req.messages), first: state.current === null, chat: false }, cwd, signal);
            (state.prepared ??= new Map()).set(c.key, done);
            prep = done;
            for (const n of done.notes) yield { type: "thinking-delta", text: "• " + n + "\n" };
          }
        }
        // A desktop chat starts with the purpose title as its first line (and as a new chat when an earlier model failed on this prompt).
        if (c.kind === "desktop-text" && state.title !== undefined && state.current === null) this.desktop?.setNextTitle(c.appId, state.title);
        const brief = [state.brief, state.handoffNote, prep?.context].filter((p): p is string => p !== undefined && p !== "").join("\n\n");
        const withBrief = state.conversation === true ? { ...req, tools: [] } : brief !== "" ? withTaskBrief(req, brief) : req;
        // After an earlier model failed on this prompt, a desktop app starts a fresh chat when it has a new-chat shortcut.
        const opened = c.kind === "desktop-text" && state.handoffNote !== undefined ? { ...c, newChat: true } : c;
        for await (const event of this.open(opened, withBrief, cwd, signal, state.resolve, guard, state.key, prep?.launch)) {
          if (!emitted && event.type === "error") {
            // From the error's status, structured kind and documented wording only.
            const u = classifyUnavailable(event.error, Date.now(), c.kind === "direct" ? c.model.providerId : undefined);
            if (u !== null) {
              failure = u;
              break;
            }
            // Any other error before the model said anything (a request it refused, an unknown model,
            // a CLI with no usable answer): the next model takes the step, instead of the turn ending.
            failure = { failed: true, reason: event.error.detail.replace(/\s+/g, " ").slice(0, 200) };
            break;
          }
          if (event.type === "text-delta" || event.type === "tool-call") emitted = true;
          // Tokens the provider or agent reported count against the task's limit; unknown adds nothing.
          if (event.type === "usage") state.taskTokens = (state.taskTokens ?? 0) + event.inputTokens + event.outputTokens;
          yield event;
        }
      } catch (e) {
        if (!emitted) failure = classifyUnavailable({ kind: "network", detail: (e as Error).message }) ?? { failed: true, reason: (e as Error).message.slice(0, 200) };
        else throw e;
      }
      // An agent that could edit files: what it really changed, even when it failed or was stopped.
      if (guard.report !== undefined) yield { type: "text-delta", text: ["", "", guard.report, ""].join("\n") };
      if (signal.aborted) return;
      if (failure === null) {
        this.router.clearStrikes(c.key);
        this.router.noteAnswer(c.key, c.kind, Date.now() - started, state.current === null);
        state.current = c;
        return;
      }
      if (failure.failed === true) {
        this.router.noteFailure(c.key, c.kind, "failed", failure.reason, Date.now() - started);
        this.router.rest(c.key, FAILED_REST_MS, "failed: " + failure.reason, undefined, { backoff: true });
        yield { type: "thinking-delta", text: "✗ " + c.label + ": no usable answer (" + failure.reason.slice(0, 120) + "). Next model takes this step…\n" };
        yield { type: "attempt-failed", reason: failure.reason, state: "failed" };
      } else {
        this.router.noteFailure(c.key, c.kind, failure.state, failure.reason, Date.now() - started);
        // Whose is the limit? Sign-in and billing belong to the account, so every model behind it
        // rests. A used-up allowance is the model's own when the provider says so (OpenCode Zen
        // limits each free model on its own), the account's when it says that (OpenRouter's
        // "free-models-per-day"), and when it says neither, the model's, until a second model of the
        // same provider runs out too (then the account's). A request too large for a model rests
        // nothing: the model is fine, only this request doesn't fit.
        const provider = who.appId;
        let account = failure.state === "AUTH" || failure.state === "BILLING_REQUIRED" || (failure.state === "QUOTA_EXHAUSTED" && failure.scope === "account");
        if (failure.state === "QUOTA_EXHAUSTED" && failure.scope !== "account" && failure.scope !== "model") account = this.quotaIsAccountWide(provider, c.key) || (c.kind === "direct" && failure.scope === undefined);
        if (c.kind !== "direct" && (failure.state === "AUTH" || failure.state === "BILLING_REQUIRED")) this.connections?.markUnavailable(provider, failure);
        if (failure.state === "CONTEXT_LIMIT") {
          state.contextFailure = failure.reason;
        } else {
          // Only waits THE-VEL chose (nothing from the provider) grow with repeated failures.
          const backoff = failure.basis === "assumed" && (failure.state === "BUSY" || failure.state === "RATE_LIMITED");
          this.router.rest(account ? provider + "/*" : c.key, failure.until - Date.now(), failure.state + ": " + failure.reason, failure.state, { backoff });
        }
        yield { type: "thinking-delta", text: "✗ " + describeUnavailable(c.label, failure) + ". Next model takes this step…\n" };
        yield { type: "attempt-failed", reason: failure.reason, state: failure.state };
      }
      // The next model continues this task; it is told what the one before it already did.
      this.noteHandoff(state, req, cwd, who, failure.failed === true ? "it failed: " + failure.reason : failure.state + ": " + failure.reason);
      state.current = null;
    }
  }

  private noteHandoff(state: RouteState, req: HarnessModelRequest, cwd: string, from: { appId: string; modelId: string | null }, reason: string): void {
    if (state.conversation === true || !hasWorkSoFar(req.messages)) return;
    try {
      const handoff = buildHandoff({ sessionId: state.key, history: req.messages, workspaceRoot: cwd, from: { providerId: from.appId, modelId: from.modelId ?? "default" }, reason });
      state.handoffNote = "<handoff>\n" + renderHandoff(handoff) + "\n</handoff>";
      state.recordHandoff?.(handoff);
    } catch { /* a handoff that can't be built never stops the fallback */ }
  }

  /**
   * Makes a CLI candidate ready through its control (control.ts), the same way for every app: a fresh session named after the purpose
   * (the app's own name option, only when its help lists one), the chosen model and effort applied and verified, and whether THE-VEL
   * bridges the files the app cannot reach. Nothing is guessed: what could not be verified is said, and the app's own model is used.
   */
  async prepareCli(c: Extract<ModelCandidate, { kind: "cli-text" }>, route: CliRoute, cwd: string, signal: AbortSignal): Promise<CliPrep> {
    const notes: string[] = [];
    if (this.controls === null || route.chat) return { notes };
    try {
      const control = await this.controls.controlFor(c.agentId);
      if (control === null) return { notes };
      const models = await control.listModels({ signal });
      const entry = models?.find((x) => x.id === c.modelId);
      const efforts = entry?.effortLevels ?? [];
      const level = c.meta?.levelResult ?? levelResolver.resolve({ key: c.key, modelId: c.modelId ?? "default", legacyTier: c.tier });
      const candidate: ControlCandidate = { key: c.key, appId: c.agentId, modelId: c.modelId, label: c.label, level, fit: c.meta?.fit ?? 0, score: c.score, efforts, effort: chooseEffort(route.level, efforts) };
      const caps = await control.capabilities();
      const prepared = await prepareApp({ control, candidate, title: route.title, needs: taskNeedsOf(route.prompt), settings: { mayActDirectly: this.policy.mayActDirectly(c.agentId) }, signal });
      const extraArgs = [...(prepared.session.launchArgs ?? []), ...(prepared.select.launchArgs ?? [])];
      const supply = (): string => supplyContext({ cwd, files: namedFiles(route.prompt), maxInputChars: caps.maxInputChars }).text;
      const context = prepared.plan.mode === "bridge" && prepared.plan.supplies.includes("files") ? supply() : "";
      notes.push(
        "Session \"" + route.title + "\" " + (prepared.session.titledByApp ? "(named in the app)" : "(the app shows no session names: the title travels in the message)") +
          " · " + (prepared.plan.mode === "bridge" ? "bridge: " + prepared.plan.reasonsForBridge.join("; ") : "native") +
          " · model " + (prepared.model ?? "the app's own") + " · effort " + (prepared.effort ?? "none set"),
        ...prepared.notes,
      );
      this.router.annotateDecision({ title: route.title, mode: prepared.plan.mode, model: prepared.model, effort: prepared.effort });
      const launch: CliLaunch = { title: route.title, supply, onNote: (n) => this.router.noteLaunch(n), ...(extraArgs.length > 0 ? { extraArgs } : {}) };
      return { launch, ...(context !== "" ? { context } : {}), notes };
    } catch (e) {
      notes.push("could not prepare " + c.agentId + " through its control (" + (e as Error).message.slice(0, 120) + "): it runs with its own defaults");
      return { notes };
    }
  }

  private open(c: ModelCandidate, req: HarnessModelRequest, cwd: string, signal: AbortSignal, resolve: Resolve, guard: GuardRef = {}, sessionKey = "default", launch?: CliLaunch): AsyncIterable<ProviderEvent> {
    if (c.kind === "direct") {
      return (async function* () {
        const { adapter, model, auth } = await resolve(c.model.providerId, c.model.modelId);
        yield* adapter.stream({ ...req, model: model.id }, auth, signal);
      })();
    }
    if (c.kind === "desktop-text") {
      const desktop = this.desktop;
      if (desktop === null) return (async function* (): AsyncGenerator<ProviderEvent> { yield { type: "error", error: { kind: "invalid_request", detail: "desktop apps are not available" } }; })();
      return desktop.stream(c.appId, req, signal, { newChat: c.newChat === true });
    }
    if (c.kind === "cli-text") {
      const way = c.acts ? { ...c.way, mayAct: true } : c.way;
      const stream = () =>
        this.cliRun !== undefined
          ? cliTextStream(c.agentId, c.modelId, req, cwd, signal, this.cliRun, way, launch)
          : way.transport === "LOCAL-HTTP"
            ? openCodeServerStream(c.modelId ?? "big-pickle", req, cwd, signal, way.structured)
            : way.transport === "CLI-ACP"
              ? acpBrainStream(sessionKey, c.agentId, c.modelId, req, cwd, signal)
              : way.transport === "MCP-SERVER" && way.file !== undefined
                ? mcpAgentStream(c.agentId, { file: way.file, args: way.args }, agentEnv(c.agentId, cwd), req, cwd, signal)
                : way.transport === "PTY" && way.file !== undefined
                  ? ptyAgentStream(c.agentId, { file: way.file, args: way.args }, agentEnv(c.agentId, cwd), req, cwd, signal)
                  : cliTextStream(c.agentId, c.modelId, req, cwd, signal, this.cliRun, way, launch);
      // c.acts: the user allowed this agent direct file access, so a snapshot comes first.
      return c.acts ? guarded(stream, cwd, c.label, guard) : stream();
    }
    // The whole task, done by the agent itself: snapshot first, the real diff after.
    return guarded(() => this.router.route(req.messages, cwd, "edit", signal), cwd, c.label, guard);
  }
}

/** The request with the brief added to the user's latest prompt (a copy; history is untouched). */
function withTaskBrief(req: HarnessModelRequest, brief: string): HarnessModelRequest {
  const at = req.messages.map((m) => m.role === "user" && m.blocks.some((b) => b.kind === "text") && !m.blocks.some((b) => b.kind === "tool_result")).lastIndexOf(true);
  if (at < 0) return req;
  const messages = req.messages.map((m, i) => (i === at ? { ...m, blocks: [...m.blocks, { kind: "text" as const, text: "<harness_reminder>\n" + brief + "\n</harness_reminder>" }] } : m));
  return { ...req, messages };
}

/** Where a guarded run leaves its report when it can't hand it over itself (it failed or was stopped). */
interface GuardRef {
  report?: string;
}

/**
 * Runs an agent that may edit the project with its own tools: the folder is copied first, and
 * what really changed is reported after, from the comparison. With no copy, it doesn't run.
 */
async function* guarded(inner: () => AsyncIterable<ProviderEvent>, cwd: string, who: string, ref: GuardRef): AsyncGenerator<ProviderEvent> {
  let snap: Snapshot;
  try {
    snap = takeSnapshot(cwd);
  } catch (e) {
    yield { type: "error", error: { kind: "invalid_request", detail: "THE-VEL could not copy the folder before letting " + who + " edit it (" + (e as Error).message + "), so it was not run." } };
    return;
  }
  const report = (): string => {
    try {
      return describeChanges(who, snap, diffSnapshot(snap));
    } catch (e) {
      return "Could not verify what " + who + " changed: comparing the folder with snapshot " + snap.id + " failed (" + (e as Error).message + ").";
    }
  };
  let handedOver = false;
  try {
    for await (const event of inner()) {
      if (event.type === "finish") {
        // The report goes into the answer itself, before it ends.
        yield { type: "text-delta", text: ["", "", report(), ""].join("\n") };
        handedOver = true;
      }
      yield event;
    }
  } finally {
    if (!handedOver) ref.report = report();
  }
}
