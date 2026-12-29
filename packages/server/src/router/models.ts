/**
 * The router picks a MODEL for each prompt; Harness-Studio is the head and runs every tool.
 *
 * Candidates, best first for the prompt's level:
 *  1. direct models: every model Harness-Studio can call itself (OpenCode Zen, OpenRouter, Groq,
 *     Gemini, local Ollama / LM Studio…), with real tool calls. Free and local first; paid ones
 *     only when the user allowed paid use. These do most of the work: fast and streaming.
 *  2. CLI models in text-command mode (agy, Codex, Claude Code): the agent only thinks, Harness-Studio
 *     runs the commands it writes (cli-text.ts). Slower: every step is a CLI call.
 *  3. last resort: a CLI agent doing the whole task with its own tools (router.ts).
 *
 * A model keeps the prompt for all its steps. If it fails before saying anything (a limit, busy,
 * a dropped connection), it rests and the next model takes the same step with the whole
 * conversation, tool calls and results included.
 */
import type { Blocker } from "./blockers.js";
import fs from "node:fs";
import path from "node:path";
import { layoutSection } from "@harness-studio/harness";
import { isBlocked } from "./blocked-models.js";
import { APP_REGISTRY } from "../desktop-scan.js";
import { DEFAULT_STALL_LIMITS, withStallGuard, type StallLimits } from "./stall-guard.js";
import type { HarnessModelRequest, ModelInfo, ProviderAdapter, ProviderAuthContext, ProviderEvent } from "@harness-studio/providers";
import { classifyUnavailable, isErrorNotice, mayBeErrorNotice, describeUnavailable, type Unavailable } from "./availability.js";
import type { CanonicalMessage } from "@harness-studio/shared";
import { buildHandoff, hasImages, historyCharCount, hasWorkSoFar, imagesAsText, renderHandoff, type TaskHandoff } from "@harness-studio/harness";
import { tierOf, type Tier } from "../model-pool.js";
import { fitFor, levelIndex, levelResolver, type Level, type LevelResult, directPoints, qualityPoints } from "./levels.js";
import { buildTaskPrompt, keepsRequestVerbatim, type BuiltPrompt } from "./prompt-builder.js";
import { buildContinuity, deriveRemaining, planFallback, renderContinuity, type FailedParty, type FallbackCandidate, type FallbackPlan, type FallbackTask } from "./fallback.js";
import { checkFit, estimateUsage, limitFromUserSettings, restKeyFor, scopeOfFailure, scopeSnapshots, USER_LIMITS_SUBJECT, type FitResult, type QuotaLedger, type QuotaScope, type QuotaSnapshot, type UsageEstimate } from "./quota-policy.js";
import { tieBreakByReliability } from "../outcomes/tiebreak.js";
import { cliTextStream, type CliLaunch, type Way } from "./cli-text.js";
import { connectorHttpStream } from "./connector-streams.js";
import { guardIntentOnly } from "./intent-guard.js";
import { checkRuleAmbiguity, looksAmbiguous } from "./ambiguity.js";
import { gateApproval } from "./approval-gate.js";
import { DEFAULT_REPAIR_ROUNDS, withRepair, type RepairHooks, type RepairRound } from "./repair.js";
import type { ApprovalPattern } from "../connectors/cookbook.js";
import { supplyContext, taskNeedsOf } from "./bridge.js";
import type { ControlHub } from "./controls.js";
import type { DesktopManager } from "./desktop/desktop-agent.js";
import { chooseEffort } from "./effort.js";
import { purposeTitle } from "./purpose.js";
import { prepareApp, type ControlCandidate } from "./route-prep.js";
import { wayMayAct } from "./connect.js";
import { openCodeServerStream } from "./opencode-server.js";
import { acpBrainStream, liveSessions } from "./acp-brain.js";
import { mcpAgentStream } from "./mcp-agent.js";
import { ptyAgentStream } from "./pty-agent.js";
import { agentEnv } from "../agents.js";
import { describeChanges, diffSnapshot, snapshotDiffs, takeSnapshot, type Snapshot } from "./snapshot.js";
import type { Connections } from "./connect.js";
import { namedFiles, taskBrief } from "./brief.js";
import { isConversation, ratePrompt, type Difficulty, type Rating } from "./rate.js";
import { analyzeTask, boundBrainRating, type TaskAnalysis } from "./task-analysis.js";
import { pictureWords } from "./desktop/picture-words.js";
import { compareLevels } from "./levels.js";
import type { Decision, Router } from "./router.js";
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
  /** A desktop app that still has to be opened and connected. */
  openable?: boolean;
  /** How many tokens its model holds, where the app says so. */
  contextWindow?: number;
}

export type ModelCandidate =
  | { kind: "direct"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; model: DirectModel; meta?: CandidateMeta }
  | { kind: "cli-text"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; agentId: string; modelId: string | null; way: Way; acts: boolean; meta?: CandidateMeta }
  | { kind: "desktop-text"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; appId: string; way: Way; /** Send everything again. */ whole?: boolean; named?: boolean; meta?: CandidateMeta }
  | { kind: "agent"; key: string; label: string; tier: Tier; level: Level; score: number; why: string; meta?: CandidateMeta };

const costOfAccess = (a: string | undefined): CostClass => (a === "free" || a === "login" || a === "paid" ? a : "unknown");

/**
 * Which allowance to spend first, among models that suit the task alike: small free allowances before the larger ones, so the
 * large ones are still there later. Free tiers are capped the tightest, a signed-in plan holds more, paid use and the model on
 * this computer come last.
 */
export const ALLOWANCE_POINTS: Readonly<Record<CostClass, number>> = { free: 6, unknown: 0, login: -3, paid: -6, local: -8 };
/** An app that has not worked yet gets a turn, so that all connected apps are used rather than the same two. */
const UNUSED_POINTS = 4;

/** A failure that isn't about availability (an empty or broken answer): this long before the next try. */
const FAILED_REST_MS = 10 * 60_000;

/** What an agent of unknown size is trusted with, and a chat window (where the whole request is typed). */
const AGENT_CONTEXT = 200_000;
const WINDOW_CONTEXT = 128_000;
/** How many tokens a candidate can be sent; 0 when nothing is known of a model that is called directly (it says so itself). */
function contextOf(c: ModelCandidate): number {
  if (c.kind === "direct") return c.model.contextWindow;
  const known = c.meta?.contextWindow ?? 0;
  return known > 0 ? known : c.kind === "desktop-text" ? WINDOW_CONTEXT : AGENT_CONTEXT;
}

/** Who answers a candidate, and how it is reached: the honest label for the app and its records. */
function identityOf(c: ModelCandidate): { appId: string; modelId: string | null; transport: string } {
  if (c.kind === "direct") return { appId: c.model.providerId, modelId: c.model.modelId, transport: "API-KEY" };
  if (c.kind === "cli-text") return { appId: c.agentId, modelId: c.modelId, transport: c.way.transport ?? "CLI-HEADLESS" };
  if (c.kind === "desktop-text") return { appId: c.appId, modelId: null, transport: "DESKTOP" };
  const [agentId, ...rest] = c.key.replace(/#whole$/, "").split("/");
  return { appId: agentId!, modelId: rest.join("/") || null, transport: "CLI-AGENT (own tools)" };
}

export interface ModelSource {
  /** Every model Harness-Studio can call itself, from the configured providers. */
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

/** What the live task records about an in-turn fallback attempt (implemented by session/live-task.ts). */
export interface RouteAttemptFailure {
  key: string;
  appId: string;
  modelId: string | null;
  scope: QuotaScope;
  state: string;
  reason: string;
  /** A limit (quota, billing, rate) rather than a plain failure. */
  exhausted: boolean;
  /** The candidate that takes over, or null when none does. */
  to: string | null;
  tier: string;
  /** What had been done when it stopped, and the hash of the continuity payload handed on (null: nothing had been done). */
  continuity: { hash: string; completed: string[]; remaining: string[]; fileChanges: Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }>; tests: Array<{ command: string; result: "passed" | "failed" }> } | null;
}

/** The live task as the router sees it: told about each attempt, asked what the workspace holds so far. */
export interface RouteLive {
  /** A candidate is about to be sent the prompt: the prompt it really gets and the quota that was known for it. */
  attemptStarted(a: { key: string; appId: string; modelId: string | null; transport: string; promptVersion: string; promptHash: string; quota: QuotaSnapshot[] }): void;
  /** The current attempt ended without answering. Ends it, records the fallback and checkpoint, and starts the next attempt when `to` is set. */
  attemptFailed(f: RouteAttemptFailure): void;
  /** The turn cannot go on without the user's approval (a significant quality drop): nothing was downgraded. */
  awaitingApproval(note: string): void;
  /** Files changed so far in this turn (the checkpoint marks), or null when not known. */
  fileChanges(): Array<{ path: string; status: "created" | "modified" | "deleted"; contentHash?: string }> | null;
  /** The workspace lease fence of the live attempt. */
  fence(): number | null;
  /** Diffs of the files changed so far in this turn (from the harness's checkpoints), when the session can make them. */
  diffs?(): Array<{ path: string; diff: string }> | null;
  /** The user approved a lower-quality continuation of this task (TaskStore.approve): the fallback policy may take it. */
  approvedDowngrade?(): boolean;
  /** The turn ended with a question to the user instead of any work. */
  needsInformation?(question: string): void;
  /** A resumed task starts from this continuation (only the remaining work), built from the saved task record. */
  resumeContinuity?(): { text: string; hash: string } | null;
  /** Remaining work the harness itself knows (e.g. the verification failure text). */
  extraRemaining?(): string[];
  /** A same-agent repair round is starting for the current attempt (router/repair.ts): recorded on the task, never hidden. */
  repairRound?(r: RepairRound & { key: string; appId: string; modelId: string | null }): void;
}

export interface RouteState {
  /** The record of the prompt in progress. */
  decision?: Decision;
  /** The user picked this app by hand: only it is asked, and it is never replaced silently by another one. */
  onlyApp?: string;
  /** The request Harness-Studio asked the user to clarify; the next prompt is the answer to that question. */
  clarifying?: string;
  /** For the current prompt: the earlier request it clarifies. */
  clarified?: string;
  /** This chat's own key: an agent's live ACP session belongs to one chat. */
  key: string;
  current: ModelCandidate | null;
  queue: ModelCandidate[];
  rating: Rating | null;
  /** The section of Harness-Studio's system prompt written for the prompt in progress (brief.ts). */
  brief?: string;
  /** The prompt in progress is small talk: answered on the fast path, with no tools sent. */
  conversation?: boolean;
  /** Work done earlier in this prompt by a model that then gave out, for the next model to continue from. */
  handoffNote?: string;
  /** Saves the handoff (the session's store), when the session has one. */
  recordHandoff?: (handoff: TaskHandoff) => void;
  /** Tokens reported so far for the prompt in progress, against the user's per-task limit. */
  taskTokens?: number;
  /** For the prompt in progress: how many models of each provider could not even be reached. */
  unreached?: Map<string, number>;
  /** How long the task in progress is expected to take, in minutes (the caller's input; the level's default otherwise). */
  estimatedTaskMinutes?: number;
  /** Why the last model refused the request as too large, when one did. */
  contextFailure?: string;
  /** The most tokens any model that was too small for the request holds. */
  contextLimit?: number;
  /** The structured analysis of the prompt in progress (task-analysis.ts): class, minimum level, critical, capabilities. */
  analysis?: TaskAnalysis;
  /** The purpose title of the prompt in progress (router/purpose.ts); it names the session in the app. */
  title?: string;
  /** What the control prepared for each CLI candidate of the prompt in progress, so later steps do not prepare again. */
  prepared?: Map<string, CliPrep>;
  /** The structured prompt the current attempt was sent (prompt-builder.ts): kept so later steps of the same attempt send the same text. */
  built?: BuiltPrompt;
  /** The continuation text and hash handed to the next candidate after a limit (fallback.ts renderContinuity). */
  continuity?: { text: string; hash: string };
  /** Candidates already tried and failed for this prompt: never planned again. */
  triedKeys?: Set<string>;
  /** The live task of the turn (session/live-task.ts), when the session records one. */
  live?: () => RouteLive | undefined;
  /** The project's folders as the current attempt was told them (kept for its later steps). */
  layout?: string;
  /** Times this prompt's step has waited for a resting model to come back. */
  waits?: number;
  resolve: Resolve;
}

/** What preparing a CLI candidate produced: launch arguments (session name, verified model and effort), bridge context and notes. */
export interface CliPrep {
  launch?: CliLaunch;
  /** The files block Harness-Studio supplies because the app cannot reach the files itself. */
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
  /** The brain says the request is too unclear to act on: the router asks the user instead of running anything. */
  needsInformation?: { reason: string };
}
export type BrainHook = (input: { prompt: string; rating: Rating; queue: ModelCandidate[] }) => Promise<BrainAdviceLike | null>;

/** The user telling Harness-Studio to act without asking. */
const GO_AHEAD = /\b(just do it|do it anyway|go ahead|you (decide|choose|pick)|(use )?your (own )?(best )?(judg(e)?ment|guess|call)|best guess|(don'?t|do not|stop) ask(ing)?( me)?|no (more )?questions|surprise me)\b/i;
export const saysGoAhead = (text: string): boolean => GO_AHEAD.test(text);

/** What the user is asked when the brain finds the request unclear. */
export function clarifyingQuestion(reason: string): string {
  const why = reason === "conflicting_instructions" ? "parts of it contradict each other" : "it can be read in several different ways, and a wrong guess would change your files";
  return "Before I run anything: this request is unclear (" + why + "). What exactly should change, where, and how will we know it is done? Reply with the details, or say \"just do it\" and I will make my best guess.";
}

export { checkRuleAmbiguity };

interface BrainProviderConfig {
  adapter: ProviderAdapter;
  auth: ProviderAuthContext;
  model: ModelInfo;
}

interface BrainClassification {
  intent: string;
  level: Difficulty;
  confidence: number;
  timeEstimate: "short" | "medium" | "long";
  preferredApp?: string;
  needsInformation?: { reason: string };
  reasoning: string;
}

async function callBrainProvider(
  config: BrainProviderConfig,
  prompt: string,
  apps: string[],
  rating: Rating,
): Promise<BrainClassification | null> {
  try {
    const brainPrompt = buildBrainPrompt(prompt, apps, rating);
    let fullText = "";
    for await (const event of config.adapter.stream(
      { 
        model: config.model.id,
        system: "",
        messages: [{ id: "brain-" + Date.now(), role: "user", blocks: [{ kind: "text", text: brainPrompt }] }], 
        tools: [], 
        metadata: { thinking: { level: "low" } }
      },
      config.auth,
      new AbortController().signal,
    )) {
      if (event.type === "text-delta") {
        fullText += event.text;
      } else if (event.type === "finish") {
        break;
      }
    }
    // Try to extract JSON from the response
    const jsonMatch = fullText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return parsed as BrainClassification;
    }
    return null;
  } catch {
    return null;
  }
}

function buildBrainPrompt(prompt: string, apps: string[], rating: Rating): string {
  return `You are the routing brain for Harness-Studio. Classify this prompt for routing to desktop chat apps.

Available apps: ${apps.join(", ")}

Prompt: ${prompt}

Current difficulty: ${rating.level} (${rating.confidence * 100}% confident)

Analyze and respond with ONLY this JSON (no extra text):
{
  "intent": "one of: code, debug, review, research, write, refactor, test, deploy, config, explain, other",
  "level": "easy|medium|hard",
  "confidence": 0.0-1.0,
  "timeEstimate": "short|medium|long",
  "preferredApp": "app id from available apps, or null",
  "needsInformation": { "reason": "why more info needed" } or null,
  "reasoning": "brief explanation"
}`;
}

/** The harness speaking to the model (a reminder, a hook's feedback): not a request of the user's. */
function isHarnessNote(message: CanonicalMessage): boolean {
  const first = message.blocks.find((b) => b.kind === "text");
  return message.role === "user" && first !== undefined && first.kind === "text" && /^<(?:harness_reminder|hook_feedback)>/.test(first.text.trimStart());
}

/** The newest message is the user's own words (a new prompt), not tool results. */
export function isNewPrompt(messages: CanonicalMessage[]): boolean {
  // Notes the harness adds behind the user's words (skills that fit, a hook's context) don't make them an old prompt;
  // a note after the model's work (its unfinished plan) is no new one.
  const last = [...messages].reverse().find((m) => !isHarnessNote(m));
  return last !== undefined && last.role === "user" && last.blocks.some((b) => b.kind === "text") && !last.blocks.some((b) => b.kind === "tool_result");
}

function lastUserText(messages: CanonicalMessage[]): string {
  for (const m of [...messages].reverse()) {
    if (m.role !== "user" || isHarnessNote(m)) continue;
    const text = m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n").trim();
    if (text !== "") return text;
  }
  return "";
}

/** Whether work was already done in this conversation: a later message then continues it. */
export function ongoingWork(messages: CanonicalMessage[]): boolean {
  return messages.slice(0, -1).some((m) => m.role === "assistant" && m.blocks.some((b) => b.kind === "tool_use"));
}

const LEVEL_RANK: Record<Difficulty, number> = { easy: 0, medium: 1, hard: 2 };
/** A message longer than this says what it wants by itself. */
const FOLLOW_UP_WORDS = 40;
/** Unless it says itself that it goes on with the work before it. */
const GOES_ON = /^\W*(?:please\s+|ok(?:ay)?[,.]?\s+|now\s+)*(?:continue|carry on|go on|keep going|resume|finish|proceed|(?:do|complete) the (?:rest|remaining|last|next))\b/i;

/** A short follow-up ("do the rest") is as hard as the task it belongs to: the user's earlier requests set the floor. */
export function carriedRating(messages: CanonicalMessage[], latest: Rating): Rating {
  const prompt = lastUserText(messages);
  if (!ongoingWork(messages) || (prompt.split(/\s+/).length > FOLLOW_UP_WORDS && !GOES_ON.test(prompt))) return latest;
  let level = latest.level;
  for (const m of messages.slice(0, -1)) {
    if (m.role !== "user" || isHarnessNote(m) || m.blocks.some((b) => b.kind === "tool_result")) continue;
    const text = m.blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n").trim();
    if (text === "" || text.startsWith("Verification failed:")) continue;
    const earlier = ratePrompt(text).level;
    if (LEVEL_RANK[earlier] > LEVEL_RANK[level]) level = earlier;
  }
  return level === latest.level ? latest : { level, confidence: latest.confidence, why: [...latest.why, "continues a " + level + " task"] };
}

/** How long a model that got stuck is left alone, and how long and how often a step waits for one to come back. */
const STUCK_REST_MS = 5 * 60_000;
const WAIT_FOR_MODELS_MS = 3 * 60_000;
const MAX_WAITS = 3;

/** The request never got to the provider. */
const NOT_REACHED = /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|UND_ERR_CONNECT/i;

/** How far below the best level fit an app may be and still go first because its daily time is running. */
const WINDOW_FIT_SLACK = 10;

/** An app whose steps take longer than this loses points, one for each further five seconds, up to the most. */
const SLOW_STEP_MS = 30_000;
const SLOW_MOST_POINTS = 30;
/** An app that answers quickly gains a few points: of two that can do the step, the quick one is asked first. */
export const quickPoints = (stepMs: number | undefined): number => (stepMs === undefined || stepMs >= SLOW_STEP_MS ? 0 : stepMs < 12_000 ? 4 : stepMs < 20_000 ? 2 : 0);
export const slowPoints = (stepMs: number | undefined): number => (stepMs === undefined ? 0 : Math.min(SLOW_MOST_POINTS, Math.max(0, Math.floor((stepMs - SLOW_STEP_MS) / 5_000))));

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
  private policy: { mayActDirectly(agentId: string): boolean; desktopOnly?: () => boolean } = { mayActDirectly: () => false };
  /** Desktop chat apps the user allowed and connected (router/desktop): candidates like any other model. */
  private desktop: DesktopManager | null = null;
  /** One AppControl per app (control.ts): names the session, selects and verifies the model and effort, plans the bridge. */
  private controls: ControlHub | null = null;
  private brain: BrainHook | null = null;
  /** Optional brain provider: when configured, this model is used for routing decisions instead of OpenClaw. */
  private brainProvider: {
    adapter: ProviderAdapter;
    auth: ProviderAuthContext;
    model: ModelInfo;
  } | null = null;
  /** What is known about each limit (quota-policy.ts): stated limits and observed exhaustion. Null: no quota check. */
  private quota: QuotaLedger | null = null;

  constructor(private readonly router: Router) {}

  /** How long each app's steps have been taking (a running average, kept over restarts). */
  private readonly pace = new Map<string, number>();

  /** The longest a step waits for a resting model to come back (tests do not wait unless they set it). */
  waitForModelsMs = process.env.VITEST === undefined ? WAIT_FOR_MODELS_MS : 0;

  /**
   * The model in charge of this task is not getting anywhere: it rests for a while and the next one continues the same task.
   * False when no model has the task.
   */
  moveOn(state: RouteState, reason: string): boolean {
    const c = state.current;
    if (c === null) return false;
    this.router.rest(c.key, STUCK_REST_MS, "stuck: " + reason.slice(0, 200), undefined, { backoff: true });
    (state.triedKeys ??= new Set()).add(c.key);
    state.handoffNote = "The model working on this before you (" + c.label + ") stopped making progress: " + reason.slice(0, 200) + ". Check what is already done, then carry on with what is left.";
    state.current = null;
    delete state.built;
    return true;
  }

  noteStepTime(appId: string, ms: number): void {
    const before = this.pace.get(appId);
    this.pace.set(appId, Math.round(before === undefined ? ms : (before + ms) / 2));
    if (this.paceFile === null) return;
    try {
      fs.mkdirSync(path.dirname(this.paceFile), { recursive: true });
      fs.writeFileSync(this.paceFile, JSON.stringify(Object.fromEntries(this.pace)));
    } catch { /* measured again after the next start */ }
  }

  private paceFile: string | null = null;
  /** What was measured before a restart still counts: a slow app must not be tried first again every time. */
  keepPace(file: string): void {
    this.paceFile = file;
    try {
      for (const [id, ms] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>)) if (typeof ms === "number" && ms > 0 && !this.pace.has(id)) this.pace.set(id, ms);
    } catch { /* nothing measured yet */ }
  }

  /** Same-agent repair rounds a step gets (intent-only or empty reply) before the next model takes it. 0 switches repair off. */
  repairRounds = DEFAULT_REPAIR_ROUNDS;

  /** Models never to be used (blocked-models.ts); null: none. */
  blocked: RegExp | null = null;
  /** The user's switch per command line (settings.ts mayUse): one that is off is never used. The desktop manager keeps the one for windows. */
  mayUseAgent: (agentId: string) => boolean = () => true;
  /** Apps the user switched on by name although the built-in never-use words cover them (settings.ts chosenOverDefaultBlock). */
  chosenApp: (kind: "cli" | "window", id: string) => boolean = () => false;

  private isLeftOut(c: ModelCandidate): boolean {
    if (c.kind === "direct") return isBlocked(this.blocked, c.key, c.label);
    const kind = c.kind === "desktop-text" ? "window" : "cli";
    const id = identityOf(c).appId;
    if (kind === "cli" ? !this.mayUseAgent(id) : this.desktop?.allowed?.(id) === false) return true;
    return isBlocked(this.blocked, c.key, c.label) && !this.chosenApp(kind, id);
  }

  /** How long a model may give nothing before the next one takes the step (0 switches the limit off). */
  stall: StallLimits = { ...DEFAULT_STALL_LIMITS };
  /** The user's explicit consent to `high` risk approval flags (never set by anything but the user's own setting). */
  consentHighRiskApproval = false;
  /** The cookbook approval flags known to exist for an agent (from its help); none by default, so no approval flag is applied unless a source says so. */
  approvalOptions: ((agentId: string) => readonly ApprovalPattern[]) | null = null;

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
   * The same facts, one group per line: the message a person reads when nothing can take a step. Long
   * lists are shortened ("and 448 more") so the reason is readable instead of one endless line.
   */
  /** Why the last ranking left this app out, or undefined when it did not. */
  private rejectionOf(appId: string): string | undefined {
    const name = this.nameOfApp(appId) ?? appId;
    return [...this.rejections.entries()].find(([, who]) => who.some((w) => w === name || w.startsWith(name + "/")))?.[0];
  }

  describeRejectionsDetailed(): string {
    const group = (why: string, who: string[]): string => {
      const shown = who.slice(0, 5).join(", ");
      const rest = who.length > 5 ? shown + ", and " + (who.length - 5) + " more" : shown;
      return "• " + why + " (" + who.length + "): " + rest;
    };
    return [...this.rejections.entries()]
      .filter(([why]) => !/^resting until /i.test(why))
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 8)
      .map(([why, who]) => group(why, who))
      .join("\n");
  }

  /** A rest reason cut to what a person needs (provider JSON bodies are long and repeat the model name). */
  private shortReason(reason: string): string {
    const text = reason.replace(/\s+/g, " ").trim();
    return text.length <= 140 ? text : text.slice(0, 137).trimEnd() + "…";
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

  /** The ways Harness-Studio found to reach each CLI agent as a model (connect.ts). */
  setConnections(connections: Connections): void {
    this.connections = connections;
  }

  setPolicy(policy: { mayActDirectly(agentId: string): boolean; desktopOnly?: () => boolean }): void {
    this.policy = policy;
  }

  /** True while the user has limited the router to desktop chat apps (Settings → Routing, a test scope). */
  private desktopOnly(): boolean {
    return this.policy.desktopOnly?.() === true;
  }

  /** The desktop apps manager; null: none. Building the router starts nothing: an app is driven only when it was allowed and connected. */
  setDesktop(desktop: DesktopManager | null): void {
    this.desktop = desktop;
  }

  setControls(controls: ControlHub | null): void {
    this.controls = controls;
  }

  /** The way the inventory's candidates chose for each app and why (inventory/candidates.ts way / wayReason); shown in a candidate's `why`. */
  private readonly wayNotes = new Map<string, string>();
  noteCandidateWays(cs: Array<{ app: string; way?: string | undefined; wayReason?: string | undefined }>): void {
    this.wayNotes.clear();
    for (const c of cs) if (c.way !== undefined && c.wayReason !== undefined) this.wayNotes.set(c.app, c.way + ": " + c.wayReason);
  }
  private wayNote(appId: string): string {
    const n = this.wayNotes.get(appId);
    return n === undefined ? "" : "; way " + n;
  }

  /** The routing brain (OpenClaw): advises on a prompt's level and the application the user named; never blocks. */
  setBrain(brain: BrainHook | null): void {
    this.brain = brain;
  }

  /** Configures a brain provider: a user-chosen model that replaces OpenClaw for routing decisions. */
  setBrainProvider(config: { adapter: ProviderAdapter; auth: ProviderAuthContext; model: ModelInfo } | null): void {
    this.brainProvider = config;
    // When a brain provider is set, create a BrainHook that uses it
    if (config !== null) {
      this.brain = async (input: { prompt: string; rating: Rating; queue: ModelCandidate[] }): Promise<BrainAdviceLike | null> => {
        try {
          const apps = input.queue
            .map((c) => identityOf(c).appId)
            .filter((id): id is string => id !== null);
          const classification = await callBrainProvider(config, input.prompt, apps, input.rating);
          if (!classification) return null;
          // Only a level the router knows: a model that answers "none" or prose keeps the rules' rating.
          const level = classification.level === "easy" || classification.level === "medium" || classification.level === "hard" ? classification.level : input.rating.level;
          // "Needs more information" stops the turn with a question: only acted on when the request text itself reads as
          // vague or contradictory (router/ambiguity.ts). A classifier that misreads a plain instruction as unclear must
          // not keep the turn from routing. A model that answers `"needsInformation": null` means "nothing to ask": keep
          // it absent, not null (the routing code tests for presence, and a null would crash it).
          const unclear = classification.needsInformation != null && looksAmbiguous(input.prompt);
          const ignored = classification.needsInformation != null && !unclear;
          const advice: BrainAdviceLike = {
            rating: level !== input.rating.level ? { level, confidence: classification.confidence, why: [classification.reasoning] } : undefined,
            preferApp: classification.preferredApp,
            note: `Brain: ${classification.intent}, ${classification.level}, ${classification.timeEstimate} (${classification.reasoning})` + (ignored ? "; unclear label ignored: the request reads clearly, routing as usual" : ""),
            ...(unclear ? { needsInformation: classification.needsInformation } : {}),
          };
          return advice;
        } catch {
          return null;
        }
      };
    } else {
      this.brain = null;
    }
  }

  /** The quota ledger: read before a routed turn starts, written when a limit is hit. */
  setQuotaLedger(ledger: QuotaLedger | null): void {
    this.quota = ledger;
  }

  /** (b) Feeds the user's configured daily token limit into the ledger (quota-policy.ts limitFromUserSettings); clears it when the user removed it. */
  syncUserLimits(): void {
    if (this.quota === null) return;
    const lim = limitFromUserSettings(this.limits());
    if (lim === null) this.quota.clearLimit("account", USER_LIMITS_SUBJECT);
    else this.quota.setLimit(lim);
  }

  /** Whether a task of this estimate fits what is known about the candidate's application, provider and model (never invents a figure). */
  private fitOf(c: ModelCandidate, est: UsageEstimate): { fit: FitResult; snaps: QuotaSnapshot[] } | null {
    if (this.quota === null) return null;
    const id = identityOf(c);
    const now = Date.now();
    const snaps = scopeSnapshots(this.quota, { appId: id.appId, providerId: id.appId, modelKey: c.key }, now);
    // The user's own daily token limit (Routing settings), when one is set: one allowance for all routed work.
    if (this.quota.known().some((k) => k.scope === "account" && k.subject === USER_LIMITS_SUBJECT)) snaps.push(this.quota.snapshot("account", USER_LIMITS_SUBJECT, now));
    return { fit: checkFit(snaps, est, now, { safetyMarginMs: this.router.windowSettings.safetyMarginMs, canCheckpoint: this.router.windowSettings.canCheckpoint }), snaps };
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

  private blockers: () => Blocker[] = () => [];
  /** What is in the way of the apps on this computer (blockers.ts), for the message when nothing can take a prompt. */
  setBlockers(read: () => Blocker[]): void {
    this.blockers = read;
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
  async rank(level: Difficulty, opts: { conversation?: boolean; estimatedTaskMinutes?: number; includeResting?: boolean; onlyApp?: string | undefined } = {}): Promise<ModelCandidate[]> {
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
    const desktopOnly = this.desktopOnly();
    if (this.source !== null && !desktopOnly) {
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
        let score = fit + directPoints(level) + qualityPoints(level, lv.score);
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
    // CLI models as plain thinkers. Desktop-only scope routes through the desktop apps' windows alone: a command line
    // is a different transport, so its agents are not candidates (and the scan that finds them is not even started).
    const agents = desktopOnly || opts.conversation === true ? null : await this.router.installed();
    const cliAgents = desktopOnly ? [] : this.router.poolAgents();
    // Include CLI agents when their associated desktop app is connected, even in desktopOnly mode.
    const desktopApps = this.desktop?.readyApps() ?? [];
    const connectedCliIds = new Set(desktopApps.map((d) => APP_REGISTRY.find((a) => a.id === d.id)?.cli).filter((id): id is string => id !== undefined));
    for (const agent of cliAgents) {
      // Only agents Harness-Studio has connected itself: it found a way their help allows and saw it work.
      const way = this.connections?.wayFor(agent.agentId) ?? null;
      if (!this.mayUseAgent(agent.agentId)) {
        reject("switched off (Settings > Routing > Apps)", agent.name);
        continue;
      }
      if (limits.localOnly) {
        reject("local-only mode is on", agent.name);
        continue;
      }
      // Allow CLI agents when their associated desktop app is connected, or when not in desktopOnly mode.
      const isConnectedViaDesktop = connectedCliIds.has(agent.agentId);
      if (!isConnectedViaDesktop && (agents === null || !agents.some((a) => a.id === agent.agentId && a.ready))) {
        reject(this.connections?.stateOf?.(agent.agentId) === "not tested" ? "not connected (no proved way in: not tested yet; Test connection in Settings > Routing allows it)" : "not connected (no proved way in)", agent.name);
        continue;
      }
      if (way === null) {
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
      if (way.model === null && !(way.transport === "LOCAL-HTTP" && way.connector === undefined)) {
        const key = agent.agentId + "/default";
        const defaultRest = this.router.restOf(key);
        if (defaultRest !== undefined) reject("resting until " + new Date(defaultRest.until).toLocaleTimeString() + " (" + (defaultRest.state ?? "failed") + ")", agent.name);
        if (defaultRest === undefined || opts.includeResting === true) {
          const recent = this.router.recentUse(agent.agentId);
          const lv = levelResolver.resolve({ key, modelId: "default", legacyTier: "balanced" });
          const fit = fitFor(level, lv.level);
          keep({ kind: "cli-text", key, label: agent.name + " · its default model", tier: "balanced", level: lv.level, score: fit + 10 - recent * 4 - slowPoints(this.pace.get(agent.agentId)) + quickPoints(this.pace.get(agent.agentId)), why: "the model " + agent.name + " was proved with on this start" + (acts ? "; may also edit files itself: snapshot first" : "; Harness-Studio runs its commands") + this.wayNote(agent.agentId), agentId: agent.agentId, modelId: null, way, acts, meta: { levelResult: lv, fit, cost: "unknown", appId: agent.agentId } }, restInfo(defaultRest));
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
        if (way.transport === "LOCAL-HTTP" && way.connector === undefined && m.access !== "free") continue;
        // The model the proof answered with goes first.
        const lv = levelResolver.resolve({ key: m.key, modelId: m.modelId, legacyTier: m.tier, contextWindow: m.contextWindow, free: m.access === "free" });
        const fit = fitFor(level, lv.level);
        let score = fit + (way.model === m.modelId ? 10 : 0) + qualityPoints(level, lv.score);
        const recent = this.router.recentUse(agent.agentId);
        score -= recent * 4 + slowPoints(this.pace.get(agent.agentId)) - quickPoints(this.pace.get(agent.agentId));
        keep({ kind: "cli-text", key: m.key, label: agent.name + " · " + m.label, tier: m.tier, level: lv.level, score, why: m.tier + ", " + agent.name + (acts ? " (may also edit files itself: snapshot first)" : " (Harness-Studio runs its commands)") + this.wayNote(agent.agentId), agentId: agent.agentId, modelId: m.modelId === "default" ? null : m.modelId, way, acts, meta: { levelResult: lv, ...(m.contextWindow !== null && m.contextWindow !== undefined && m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}), fit, cost: costOfAccess(m.access), appId: agent.agentId } }, restInfo(modelRest));
      }
    }
    // One look at the screen, so an app that is already open is tried before one that has to be started and waited for.
    // Never in a test (it would probe the machine), and never able to hold a prompt up: a driver that is slow to answer
    // just means no app is known to be open.
    const onScreen = this.desktop !== null && process.env.VITEST === undefined
      ? await Promise.race([this.desktop.visibleApps().catch(() => new Set<string>()), new Promise<Set<string>>((resolve) => setTimeout(() => resolve(new Set<string>()), 1500))])
      : new Set<string>();
    // Desktop chat apps: allowed by the user and connected (a profile that round-tripped). Their model is whatever the app is set to.
    // An app the user chose by name is used whatever happened to it a moment ago.
    const chosen = opts.onlyApp === undefined ? undefined : this.desktop?.choosableApps?.().find((a) => a.id === opts.onlyApp);
    // One app with a command line and a window: the command line is the easier way, so its window (connected or not) stays out while the
    // command line can really take this step: connected, signed in, not resting, not blocked and allowed to run. In every other case
    // (missing, not set up, signed out, failing, out of allowance) the window is offered.
    const overCli = new Set(
      out.flatMap((c) => {
        if (c.kind !== "cli-text" || c.agentId === undefined) return [];
        if (this.router.restOf(c.key) !== undefined) return [];
        if (this.isLeftOut(c)) return [];
        if (c.meta?.cost === "paid" && !limits.allowPaid) return [];
        return [c.agentId];
      }),
    );
    const cliInstead = (id: string): string | undefined => {
      const cli = APP_REGISTRY.find((a) => a.id === id)?.cli;
      return chosen === undefined && cli !== undefined && overCli.has(cli) ? cli : undefined;
    };
    if (this.desktop !== null) {
      for (const d of chosen?.connected === true ? [chosen] : this.desktop.readyApps()) {
        if (cliInstead(d.id) !== undefined) {
          reject("its command line works and is easier", d.name);
          continue;
        }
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
        keep({ kind: "desktop-text", ...(chosen !== undefined ? { named: true } : {}), key, label: d.name + " · chat", tier: "balanced", level: lv.level, score: fit + 5 + (onScreen.has(d.id) ? 6 : 0) - recent * 4 - slowPoints(this.pace.get(d.id)) + quickPoints(this.pace.get(d.id)), why: "the " + d.name + " desktop app, driven through its window; Harness-Studio runs its commands" + this.wayNote(d.id), appId: d.id, way: { args: [], inline: false, structured: false, transport: "DESKTOP" }, meta: { levelResult: lv, fit, cost: "login", appId: d.id } }, restInfo(deskRest));
      }
    }
    // Installed desktop apps that are closed or not connected yet: opened and connected when picked. Never for small talk, and not
    // while the same product answers over its command line; a command line that needs a sign-in falls back to the app here.
    if (this.desktop !== null && opts.conversation !== true && !limits.localOnly) {
      for (const d of chosen?.connected === false ? [chosen] : this.desktop.openableApps?.() ?? []) {
        if (cliInstead(d.id) !== undefined) continue;
        const key = d.id + "/chat";
        if (this.router.restOf(key) !== undefined) continue;
        const lv = levelResolver.resolve({ key, modelId: d.id + "-desktop", legacyTier: "balanced" });
        const fit = fitFor(level, lv.level);
        keep({ kind: "desktop-text", ...(chosen !== undefined ? { named: true } : {}), key, label: d.name + " \u00b7 chat", tier: "balanced", level: lv.level, score: fit - 5 + (onScreen.has(d.id) ? 16 : 0) - this.router.recentUse(d.id) * 4 - slowPoints(this.pace.get(d.id)) + quickPoints(this.pace.get(d.id)), why: "the " + d.name + " desktop app, opened and connected for this prompt; Harness-Studio runs its commands", appId: d.id, way: { args: [], inline: false, structured: false, transport: "DESKTOP" }, meta: { levelResult: lv, fit, cost: "login", appId: d.id, openable: true } }, restInfo(undefined));
      }
    }
    for (const c of out) {
      c.score += ALLOWANCE_POINTS[c.meta?.cost ?? "unknown"] + (this.router.unused(c.kind === "direct" ? c.model.providerId : identityOf(c).appId) ? UNUSED_POINTS : 0);
    }
    // Between equal policy scores the higher public benchmark score goes first (a model without one counts as lowest).
    const measured = (c: ModelCandidate): number => c.meta?.levelResult.score ?? -1;
    out.sort((a, b) => b.score - a.score || measured(b) - measured(a));
    // Then the outcome ledger's reliability reorders equal policy scores: what really worked here outranks a public score.
    const ordered = this.tieBreak(out, level);
    // Last resort: an agent doing the whole task itself, only if the user let it edit files (never in desktop-only scope).
    if (opts.conversation !== true && !limits.localOnly && !desktopOnly) {
      for (const c of this.router.rank(level).filter((r) => this.mayDoWholeTask(r.model.agentId)).slice(0, 3)) {
        const lv = c.level ?? this.router.levelOfModel(c.model);
        ordered.push({ kind: "agent", key: c.model.key + "#whole", label: c.model.agentId + " · " + c.model.label + " (whole task)", tier: c.model.tier, level: lv.level, score: -100, why: "last resort: the agent does the whole task with its own tools", meta: { levelResult: lv, fit: fitFor(level, lv.level), cost: costOfAccess(c.model.access), appId: c.model.agentId } });
      }
    }
    const live = this.withWindows(ordered, level, opts.estimatedTaskMinutes);
    // Models the owner does not want used are never offered, whoever serves them.
    return [...live, ...rested.sort((a, b) => b.score - a.score)].filter((c) => !this.isLeftOut(c) && (opts.onlyApp === undefined || identityOf(c).appId === opts.onlyApp));
  }

  /**
   * An agent may do a whole task only when the user let it edit files AND it has a proved way in (a connection Harness-Studio saw
   * work, or an MCP worker that is pulling tasks right now). A model list alone is never proof (finding F2).
   */
  private mayDoWholeTask(agentId: string): boolean {
    if (!this.policy.mayActDirectly(agentId)) return false;
    return (this.connections?.wayFor(agentId) ?? null) !== null || this.router.connectedWorkers().some((w) => w.id === agentId);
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

  private nameOfApp(appId: string): string | null {
    return this.connections?.view().find((c) => c.agentId === appId)?.name ?? this.desktop?.view().find((a) => a.id === appId)?.name ?? null;
  }

  /** The app a candidate belongs to, when it is an agent (only agents have time windows). */
  private agentOf(c: ModelCandidate): string | null {
    return c.kind === "direct" ? null : identityOf(c).appId;
  }

  /** Open time windows first (soonest end, then the same app as last time); everything else in its order. */
  private withWindows(out: ModelCandidate[], level: Difficulty, estimated?: number): ModelCandidate[] {
    // An app that still has to be opened is never put first for its time window: that costs minutes and may fail.
    // Nor for work that others are clearly better at, nor for a quick question that others are scored well above it for (the answer from
    // a chat window takes most of a minute, a free model's a second or two): the time is worth using, but not at the price of the answer.
    const best = Math.max(0, ...out.map((c) => c.meta?.fit ?? 0));
    const top = Math.max(...out.map((c) => c.score));
    const worthFirst = (c: ModelCandidate) => (c.meta?.fit ?? 0) >= best - WINDOW_FIT_SLACK && (level !== "easy" || c.score >= top - WINDOW_FIT_SLACK);
    return this.router.orderByWindows(out, (c) => ({ id: c.key, appId: c.meta?.openable === true ? null : this.agentOf(c) }), level, estimated, worthFirst).map(({ item, note }) => (note === "" ? item : { ...item, why: item.why + "; " + note }));
  }

  /** The model chosen for the prompt in progress, per session loop. */
  stream(state: RouteState, req: HarnessModelRequest, cwd: string, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    return this.run(state, req, cwd, signal);
  }

  private async *run(state: RouteState, req: HarnessModelRequest, cwd: string, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const requestTokens = Math.ceil((historyCharCount(req.messages) + JSON.stringify([req.system ?? "", req.tools ?? []]).length) / 4);
    // Lock check: without the brain key the Universal Router does not route at all. Tests run the
    // router with their own fixtures (no vault), so they are exempt.
    if (this.brainProvider === null && process.env.VITEST === undefined) {
      yield { type: "error", error: { kind: "invalid_request", detail: "Universal Router is locked: no brain provider configured. Add an API key in Settings → Routing." } };
      return;
    }
    // The same task, between models (one stopped making progress, or the harness sent a reminder): it is not rated or questioned again.
    if (!isNewPrompt(req.messages) && state.current === null && state.rating !== null) {
      if (state.queue.every((q) => this.router.restOf(q.key) !== undefined)) state.queue = await this.rank(state.rating.level, { conversation: state.conversation === true, onlyApp: state.onlyApp });
    } else if (isNewPrompt(req.messages) || state.current === null) {
      // Fast path: small talk doesn't wait for the agents to be prepared, scan anything, get a
      // task brief or carry Harness-Studio's tool schemas.
      // (An app picked by hand is asked even for small talk; the fast path only knows models called directly.)
      const chat = state.onlyApp === undefined && isNewPrompt(req.messages) && isConversation(lastUserText(req.messages));
      state.conversation = chat;
      if (!chat) {
        // Desktop-only scope: the installed CLI agents are not scanned or prepared at all.
        const step = this.desktopOnly() ? null : this.router.preparationStep();
        if (step !== null) yield { type: "thinking-delta", text: "Getting the models on this device ready: " + step + "…\n" };
        if (!this.desktopOnly()) await this.router.waitUntilReady();
      }
      const prompt = lastUserText(req.messages);
      // A message that continues work already under way is never stopped with a question, and keeps that work's difficulty.
      const ongoing = ongoingWork(req.messages);
      let rating: Rating = chat ? { level: "easy", confidence: 1, why: ["conversation: fast path, no tools sent"] } : carriedRating(req.messages, ratePrompt(prompt));
      delete state.handoffNote;
      delete state.contextFailure;
      delete state.contextLimit;
      if (chat) delete state.analysis;
      else state.analysis = analyzeTask(prompt);
      delete state.prepared;
      delete state.built;
      delete state.continuity;
      // A prompt that follows Harness-Studio's question answers it: never asked twice in a row.
      delete state.clarified;
      if (state.clarifying !== undefined) {
        state.clarified = state.clarifying;
        delete state.clarifying;
      }
      // A resumed task (POST /api/tasks/:id/resume) begins from its saved continuation: only the remaining work, never a redo.
      const resumed = state.live?.()?.resumeContinuity?.() ?? null;
      if (resumed !== null) state.continuity = resumed;
      state.triedKeys = new Set();
      state.taskTokens = 0;
      delete state.unreached;
      delete state.waits;
      const rankFor = (level: Difficulty) => this.rank(level, { conversation: chat, onlyApp: state.onlyApp, ...(state.estimatedTaskMinutes !== undefined ? { estimatedTaskMinutes: state.estimatedTaskMinutes } : {}) });
      state.queue = await rankFor(rating.level);
      // The user's own token limit (Routing settings) is a ledger limit too, read afresh each prompt (evidence "assumed": it is the user's ceiling, not a provider figure).
      this.syncUserLimits();
      // The routing brain (OpenClaw) may advise: a different level, or the application the user named. It never blocks and never decides alone.
      let brainNote = "";
      let advice: BrainAdviceLike | null = null;
      if (!chat && this.brain !== null) {
        try {
          advice = await this.brain({ prompt, rating, queue: state.queue });
        } catch { /* the rules answer */ }
        // needs_information stops the turn with a question, unless the user already answered one or told us to just do it.
        // A harness repair round and a resumed task continue accepted work: never stopped.
        if (advice?.needsInformation != null && !ongoing && state.clarified === undefined && resumed === null && !saysGoAhead(prompt) && !prompt.startsWith("Verification failed:")) {
          const question = clarifyingQuestion(advice.needsInformation.reason);
          state.clarifying = prompt;
          state.queue = [];
          state.current = null;
          state.rating = rating;
          yield { type: "thinking-delta", text: advice.note + "\n" };
          state.live?.()?.needsInformation?.(question);
          yield { type: "text-delta", text: question };
          yield { type: "finish", reason: "stop" };
          return;
        }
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
            if (mayPutFirst(state.queue, app, prompt)) state.queue = [...state.queue.filter((q) => identityOf(q).appId === app), ...state.queue.filter((q) => identityOf(q).appId !== app)];
          }
        }
      }
      // When the brain is off or gave no advice, rule-based ambiguity check:
      if (!chat && !ongoing && advice === null) {
        const ruleAmbiguity = checkRuleAmbiguity(prompt);
        if (ruleAmbiguity !== null && state.clarified === undefined && resumed === null && !saysGoAhead(prompt) && !prompt.startsWith("Verification failed:")) {
          const question = clarifyingQuestion(ruleAmbiguity);
          state.clarifying = prompt;
          state.queue = [];
          state.current = null;
          state.rating = rating;
          yield { type: "thinking-delta", text: "Rule-based routing: ambiguous request\n" };
          state.live?.()?.needsInformation?.(question);
          yield { type: "text-delta", text: question };
          yield { type: "finish", reason: "stop" };
          return;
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
      state.decision = this.router.startDecision(prompt, rating, state.title);
      // Known quota before the turn starts: a candidate whose limit cannot hold this task is not the first choice (never invented: unknown stays unknown).
      if (!chat && state.analysis !== undefined && this.quota !== null && state.queue.length > 0) {
        const est = estimateUsage(state.analysis.complexity);
        const checks = state.queue.map((q) => ({ q, r: this.fitOf(q, est)! }));
        const rank = (f: string): number => (f === "yes" ? 0 : f === "unknown" ? 1 : 2);
        const ordered = checks.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x.r.fit.fit) - rank(b.x.r.fit.fit) || a.i - b.i).map((y) => y.x);
        this.router.forDecision(state.decision).noteDecisionExtra({ quotaChecks: checks.map((x) => ({ key: x.q.key, fit: x.r.fit.fit, blockers: x.r.fit.blockers })) });
        const blocked = checks.filter((x) => x.r.fit.fit === "no");
        if (blocked.length > 0 && ordered.some((x) => x.r.fit.fit !== "no")) {
          const firstOk = ordered.find((x) => x.r.fit.fit !== "no")!;
          yield { type: "thinking-delta", text: "Quota: " + blocked.map((x) => x.q.label + " does not fit (" + x.r.fit.blockers.join("; ") + ")").join(" | ") + ". Preferring " + firstOk.q.label + (firstOk.r.fit.fit === "unknown" ? " (its quota is not known: progress is saved if it runs out)" : "") + ".\n" };
          state.queue = ordered.map((x) => x.q);
        } else if (blocked.length > 0) {
          yield { type: "thinking-delta", text: "Quota: every candidate's known limit is used up (" + blocked.map((x) => x.q.label + ": " + x.r.fit.blockers[0]).join(" | ") + "). Trying the best anyway: the figures may be stale.\n" };
        }
      }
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
          state.queue = await this.rank(state.rating?.level ?? "medium", { onlyApp: state.onlyApp, ...(state.estimatedTaskMinutes !== undefined ? { estimatedTaskMinutes: state.estimatedTaskMinutes } : {}) });
        }
      }
      // A model whose provider was set aside meanwhile (e.g. OpenRouter's daily allowance used up
      // by the model before it) is skipped, not tried again (2026-11-09: 8 tries after the first).
      while (state.current === null && state.queue.length > 0 && this.router.restOf(state.queue[0]!.key) !== undefined) state.queue.shift();
      const c = state.current ?? state.queue.shift();
      const holds = c === undefined ? 0 : contextOf(c);
      if (c !== undefined && holds > 0 && requestTokens > holds) {
        state.current = null;
        state.contextFailure ??= c.label + " holds " + holds + " tokens";
        state.contextLimit = Math.max(state.contextLimit ?? 0, holds);
        continue;
      }
      if (c === undefined) {
        // Too big for every model that was tried: say so in the words the loop reads, so it can shrink the request.
        if (state.contextFailure !== undefined) {
          yield { type: "error", error: { kind: "context_overflow", detail: "Every model that could take this refused it as too large (" + state.contextFailure + ")" + (state.contextLimit !== undefined ? ". Request too large: maximum context length is " + state.contextLimit + " tokens" : "") } };
          return;
        }
        // Every model is resting or was tried: one that is free again is used, or the next to come back is waited for.
        if (state.conversation !== true && (state.waits ?? 0) < MAX_WAITS && this.waitForModelsMs > 0) {
          state.waits = (state.waits ?? 0) + 1;
          const level = state.rating?.level ?? "medium";
          let again = await this.rank(level, { onlyApp: state.onlyApp });
          if (again.every((q) => q.kind === "agent")) {
            const soonest = this.router.resting().sort((a, b) => a.until - b.until)[0];
            const pause = soonest === undefined ? Number.POSITIVE_INFINITY : soonest.until - Date.now() + 500;
            if (pause <= this.waitForModelsMs) {
              yield { type: "thinking-delta", text: "Every model is resting; waiting " + Math.max(1, Math.round(pause / 1000)) + " s for " + soonest!.key + "\u2026\n" };
              await new Promise<void>((resolve) => { const timer = setTimeout(resolve, Math.max(0, pause)); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
              if (signal.aborted) return;
              again = await this.rank(level, { onlyApp: state.onlyApp });
            }
          }
          if (again.some((q) => q.kind !== "agent")) {
            state.queue = again;
            continue;
          }
        }
        if (state.onlyApp !== undefined) {
          const app = state.onlyApp;
          const rest = this.router.resting().find((r) => r.key.split("/")[0] === app);
          const why = rest !== undefined ? this.shortReason(rest.reason) + " (back at " + new Date(rest.until).toLocaleTimeString() + ")" : !this.mayUseAgent(app) && this.desktop?.allowed?.(app) !== true ? "it is switched off (Settings > Routing > Apps)" : isBlocked(this.blocked, app) && !this.chosenApp("cli", app) && !this.chosenApp("window", app) ? "it is on your never-use list" : (this.rejectionOf(app) ?? this.desktop?.view().find((a) => a.id === app)?.lastConnect?.reason ?? "it is not connected right now, or it gave no usable answer");
          const fix = this.blockers().find((b) => b.app === app)?.fix;
          yield { type: "error", error: { kind: "invalid_request", detail: (this.nameOfApp(app) ?? app) + " can't take this: " + why.replace(/\.$/, "") + "." + (fix !== undefined ? "\n\nWhat to do: " + fix : "") + "\n\nYou picked this app yourself, so no other one was asked. Choose Auto to let the router move on, or look at the app under Settings > Routing > Apps." } };
          return;
        }
        // Every reason on its own line: one model per line with its real reason, so the message is read instead of scrolled past.
        const restingLines = this.router
          .resting()
          .slice(0, 6)
          .map((r) => "• " + r.key + " — " + this.shortReason(r.reason) + " (back at " + new Date(r.until).toLocaleTimeString() + ")")
          .join("\n");
        const because = this.describeRejectionsDetailed();
        const detail = ["No model can take this step."];
        if ([...(state.unreached?.values() ?? [])].some((n) => n >= 2)) detail.push("", "Your internet connection looks slow or down: " + [...state.unreached!.keys()].join(", ") + " could not be reached.");
        if (restingLines !== "") detail.push("", "Resting after a limit or failure:", restingLines);
        if (because !== "") detail.push("", "Left out:", because);
        const blocking = this.blockers().slice(0, 6);
        if (blocking.length > 0) detail.push("", "What is blocking, and what to do:", ...blocking.map((b) => "• " + b.what + " " + b.fix));
        detail.push("", "Add a working provider key, sign in to an app, or retry after a rest ends. The whole list, with a copy button, is under Settings > Routing > Apps.");
        yield { type: "error", error: { kind: "invalid_request", detail: detail.join("\n") } };
        return;
      }
      if (state.current === null) yield { type: "thinking-delta", text: "→ " + c.label + " (" + c.why + ")\n" };
      const started = Date.now();
      let emitted = false;
      let held = "";
      let stepTokens = 0;
      let failure: (Unavailable & { failed?: false }) | { failed: true; reason: string } | null = null;
      const who = identityOf(c);
      // Who is answering, so the reply and its tokens are recorded under the real app and model.
      yield { type: "answered-by", ...who };
      const guard: GuardRef = {};
      try {
        // Harness-Studio's own system prompt, plus the part written for this prompt, for whichever model.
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
        // The structured, versioned task prompt for this attempt (prompt-builder.ts): the user's request verbatim in its own section, Harness-Studio's
        // rules and any continuation labelled as generated. One prompt per attempt; the next step of the same attempt sends the same text.
        let built: BuiltPrompt | undefined;
        // Each model that takes the work is shown the folders as they are now, so it adds to that layout instead of making its own.
        if (state.current === null || state.layout === undefined) state.layout = state.conversation === true ? "" : (layoutSection(cwd) ?? "");
        if (state.conversation !== true && state.analysis !== undefined) {
          if (state.current === null || state.built === undefined) {
            // The layout goes inside the prompt, so the recorded hash covers everything the app was sent.
            built = buildTaskPrompt(state.analysis, { target: { appId: who.appId, modelId: who.modelId }, ...(state.layout !== "" ? { projectContext: state.layout } : {}), ...(state.brief !== undefined ? { harnessRules: state.brief } : {}), ...(state.continuity !== undefined ? { continuation: state.continuity.text } : {}) });
            state.built = built;
            this.router.forDecision(state.decision).notePrompt({ key: c.key, version: built.version, hash: built.hash, verbatim: keepsRequestVerbatim(built, state.analysis.request), continuityHash: state.continuity?.hash ?? null });
            const est = estimateUsage(state.analysis.complexity);
            state.live?.()?.attemptStarted({ key: c.key, appId: who.appId, modelId: who.modelId, transport: who.transport, promptVersion: built.version, promptHash: built.hash, quota: this.fitOf(c, est)?.snaps ?? [] });
          } else built = state.built;
        }
        const earlier = state.clarified !== undefined ? "The user's earlier request was:\n" + state.clarified + "\nYou asked them to clarify it; their newest message is the answer. Do the earlier request as clarified." : undefined;
        const brief = [built?.text ?? state.brief, built === undefined ? state.layout : undefined, earlier, state.handoffNote, prep?.context].filter((p): p is string => p !== undefined && p !== "").join("\n\n");
        const withBrief = state.conversation === true ? { ...req, tools: [] } : brief !== "" ? withTaskBrief(req, brief) : req;
        // After an earlier model failed on this prompt, a desktop app is told everything again, in the chat it has for the project.
        const opened = c.kind === "desktop-text" && state.handoffNote !== undefined ? { ...c, whole: true } : c;
        // Desktop apps and workers answer all at once too, and driving a window takes time.
        // A deep-reasoning model may think for a long time before its first word: the stronger the model, the longer it gets.
        const patience = c.level === "max" || c.level === "extra" ? 3 : c.level === "high" ? 2 : 1;
        // A one-shot command-line run prints only when it is done, and a reply with several files takes it minutes: twice the patience.
        const silent = c.kind === "cli-text" && !c.acts && (c.way.transport ?? "CLI-HEADLESS") === "CLI-HEADLESS" ? 2 : 1;
        const stallMs = patience * silent * (c.kind === "direct" ? this.stall.directMs : c.kind !== "cli-text" || c.acts ? this.stall.actingMs : this.stall.agentMs);
        for await (const event of withStallGuard((attempt) => this.open(opened, withBrief, cwd, attempt, state.resolve, guard, state.key, prep?.launch, this.repairHooks(state, c, who)), signal, stallMs)) {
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
          // An app that prints its own trouble as if it were the answer ("network issue, please try again") has not answered: the next model
          // takes the step. The beginning of such a text is held back until it is clear what it is.
          if (c.kind !== "direct" && !emitted) {
            if (event.type === "text-delta" && mayBeErrorNotice(held + event.text)) {
              held += event.text;
              continue;
            }
            if (event.type === "finish" && isErrorNotice(held)) {
              failure = classifyUnavailable({ detail: held }) ?? classifyUnavailable({ kind: "network", detail: held });
              held = "";
              break;
            }
            if (held !== "" && (event.type === "text-delta" || event.type === "tool-call" || event.type === "finish")) {
              emitted = true;
              yield { type: "text-delta", text: held };
              held = "";
            }
          }
          if (event.type === "text-delta" || event.type === "tool-call") emitted = true;
          // Tokens the provider or agent reported count against the task's limit; unknown adds nothing.
          if (event.type === "usage") {
            state.taskTokens = (state.taskTokens ?? 0) + event.inputTokens + event.outputTokens;
            stepTokens += event.inputTokens + event.outputTokens;
          }
          yield event;
        }
        if (held !== "" && failure === null) {
          emitted = true;
          yield { type: "text-delta", text: held };
        }
      } catch (e) {
        if (!emitted) failure = classifyUnavailable({ kind: "network", detail: (e as Error).message }) ?? { failed: true, reason: (e as Error).message.slice(0, 200) };
        else throw e;
      }
      // What an agent that edits files itself really changed: the harness verifies these like its own writes.
      if (guard.snap !== undefined) {
        try {
          const d = diffSnapshot(guard.snap);
          this.router.forDecision(state.decision).noteActedFiles([...d.added.map((p) => ({ path: p, change: "created" as const })), ...d.modified.map((p) => ({ path: p, change: "modified" as const })), ...d.removed.map((p) => ({ path: p, change: "deleted" as const }))]);
        } catch { /* the report already says the comparison failed */ }
      }
      // An agent that could edit files: what it really changed, even when it failed or was stopped.
      if (guard.report !== undefined) yield { type: "text-delta", text: ["", "", guard.report, ""].join("\n") };
      if (signal.aborted) return;
      if (c.kind !== "direct") this.noteStepTime(who.appId, Date.now() - started);
      if (failure === null) {
        // What Harness-Studio itself observed: one more request (and the tokens the app reported) on this model and application.
        if (this.quota !== null && state.conversation !== true) {
          this.quota.record("model", c.key, Date.now(), { requests: 1, tokens: stepTokens });
          this.quota.record("application", who.appId, Date.now(), { requests: 1, tokens: stepTokens });
          this.quota.record("account", USER_LIMITS_SUBJECT, Date.now(), { requests: 1, tokens: stepTokens });
        }
        this.router.clearStrikes(c.key);
        // The first answer starts the app's time window, if it has one (an app that failed used none of it); it is also the app to stay on.
        if (c.kind !== "direct") this.router.noteWindowUse(who.appId);
        this.router.forDecision(state.decision).noteAnswer(c.key, c.kind, Date.now() - started, state.current === null);
        state.current = c;
        return;
      }
      let restedWhole = false;
      if (failure.failed === true) {
        this.router.forDecision(state.decision).noteFailure(c.key, c.kind, "failed", failure.reason, Date.now() - started);
        this.router.rest(c.key, FAILED_REST_MS, "failed: " + failure.reason, undefined, { backoff: true });
        yield { type: "thinking-delta", text: "✗ " + c.label + ": no usable answer (" + failure.reason.slice(0, 120) + "). Next model takes this step…\n" };
        yield { type: "attempt-failed", reason: failure.reason, state: "failed" };
      } else {
        this.router.forDecision(state.decision).noteFailure(c.key, c.kind, failure.state, failure.reason, Date.now() - started);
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
          // Only waits Harness-Studio chose (nothing from the provider) grow with repeated failures.
          const backoff = failure.basis === "assumed" && (failure.state === "BUSY" || failure.state === "RATE_LIMITED");
          // Trying a desktop app again costs a minute or more of the user's time, not a second: it is left alone longer.
          const restMs = Math.max(failure.until - Date.now(), c.kind === "desktop-text" && backoff ? DESKTOP_BUSY_REST_MS : 0);
          this.router.rest(account ? provider + "/*" : c.key, restMs, failure.state + ": " + failure.reason, failure.state, { backoff });
          restedWhole = account;
          // Not reached at all (no connection, no name lookup): that is the way to the provider, not this model. After the second such
          // model the rest of the provider is left alone for a minute instead of being waited for one by one.
          if (c.kind === "direct" && NOT_REACHED.test(failure.reason)) {
            const missed = ((state.unreached ??= new Map()).get(provider) ?? 0) + 1;
            state.unreached.set(provider, missed);
            if (missed >= 2 && !account) {
              this.router.rest(provider + "/*", 60_000, "BUSY: " + provider + " could not be reached (" + failure.reason.slice(0, 80) + ")", "BUSY");
              yield { type: "thinking-delta", text: provider + " can't be reached right now: your internet connection may be slow or down. Trying another way…\n" };
            }
          }
        }
        yield { type: "thinking-delta", text: "✗ " + describeUnavailable(c.label, failure) + ". Next model takes this step…\n" };
        yield { type: "attempt-failed", reason: failure.reason, state: failure.state };
      }
      // The next model continues this task; it is told what the one before it already did.
      const reason = failure.failed === true ? "it failed: " + failure.reason : failure.state + ": " + failure.reason;
      const handoff = this.noteHandoff(state, req, cwd, who, reason);
      const failedState = failure.failed === true ? "failed" : failure.state;
      const scoped = scopeOfFailure({ state: failedState, detail: failure.reason });
      const exhausted = failure.failed !== true && (failure.state === "QUOTA_EXHAUSTED" || failure.state === "BILLING_REQUIRED" || failure.state === "RATE_LIMITED");
      // The scope the router really acted on: explicit wording (account, key, model) as read; an unowned quota is the model's until a second model of the provider says otherwise.
      const scope: QuotaScope = scoped.scope === "application" || scoped.scope === "provider" ? (restedWhole ? "application" : "model") : scoped.scope;
      if (exhausted && this.quota !== null && scope !== "session") this.quota.markExhausted(scope, scope === "model" ? c.key : who.appId, Date.now(), failure.failed !== true && failure.basis === "provider" ? failure.until : null);
      // Rest the right key for an explicit scope the checks above did not already cover (restKeyFor).
      const restKey = restKeyFor(scoped, { appId: who.appId, modelKey: c.key });
      if (failure.failed !== true && restKey !== null && restKey.endsWith("/*") && scoped.rests === "provider" && this.router.restOf(restKey) === undefined && failure.state !== "CONTEXT_LIMIT") this.router.rest(restKey, Math.max(60_000, failure.until - Date.now()), failure.state + ": " + failure.reason + " (" + scoped.scope + " scope)", failure.state);
      (state.triedKeys ??= new Set()).add(c.key);
      // A command line that just failed kept its app's window out of the queue: that window is the next way to the same app. After a used-up
      // allowance it waits behind the others, as the app may count both against one account.
      if (c.kind === "cli-text" && state.conversation !== true) {
        const queued = new Set(state.queue.map((q) => q.key));
        const windows = (await this.rank(state.rating?.level ?? "medium", { onlyApp: state.onlyApp }))
          .filter((q) => q.kind === "desktop-text" && !queued.has(q.key) && state.triedKeys?.has(q.key) !== true && APP_REGISTRY.find((a) => a.id === identityOf(q).appId)?.cli === c.agentId);
        if (windows.length > 0) {
          state.queue = exhausted ? [...state.queue, ...windows] : [...windows, ...state.queue];
          yield { type: "thinking-delta", text: c.label + " did not work, so " + windows.map((q) => q.label).join(", ") + " can take over through its window.\n" };
        }
      }
      // The next candidate, by the downgrade policy (fallback.ts planFallback): same level first, a lower one only when it is allowed, and never a significant drop without the user's approval.
      const plan = this.planNext(state, c, who, scope, reason);
      // Approval is for a real loss of quality. When nothing available is lower than the app that stopped (the task's minimum level is a
      // separate, earlier note: "Quality: no connected model reaches the minimum"), the next candidate is simply taken.
      // A transient failure (rate limit, busy, a plain failed answer) clears in minutes: the next candidate is taken as before and the drop is recorded.
      // A used-up allowance is the same: the user wants the work to go on with the next app, and is told of the drop. Only a critical task
      // (data loss, money, security) waits for them.
      const needsApproval = plan !== null && plan.kind === "needs-approval" && plan.qualityDrop > 0 && state.analysis?.critical === true;
      const takeTo = plan !== null && !needsApproval && (plan.kind === "switch" || plan.kind === "needs-approval") ? plan.to : null;
      if (takeTo !== null) {
        const head = state.queue.find((q) => this.router.restOf(q.key) === undefined);
        if (head !== undefined && head.key !== takeTo.key && levelIndex(head.level) < levelIndex(c.level)) {
          const to = state.queue.find((q) => q.key === takeTo.key);
          if (to !== undefined) {
            state.queue = [to, ...state.queue.filter((q) => q !== to)];
            yield { type: "thinking-delta", text: "Fallback policy: " + to.label + " (level " + to.level + ") before " + head.label + " (level " + head.level + "): same or higher level first.\n" };
          }
        }
      }
      if (takeTo !== null && levelIndex(takeTo.level) < levelIndex(c.level)) yield { type: "thinking-delta", text: "Downgrade: " + c.label + " (level " + c.level + ") -> " + takeTo.key + " (level " + takeTo.level + "), recorded on the task" + (plan?.kind === "needs-approval" ? " (the work goes on by itself)" : "") + ".\n" };
      const nextC = needsApproval ? undefined : state.queue.find((q) => this.router.restOf(q.key) === undefined);
      const continuity = this.continuityFor(state, c, who, handoff, scope, failure.failed === true ? failure.reason : failure.state + ": " + failure.reason, cwd, guard);
      if (continuity !== null) state.continuity = { text: renderContinuity(continuity.payload), hash: continuity.payload.hash };
      const tier = nextC === undefined ? "none-left" : plan?.kind === "switch" && plan.to.key === nextC.key ? plan.tier : identityOf(nextC).appId === who.appId ? "same-app-other-model" : "other-app";
      state.live?.()?.attemptFailed({ key: c.key, appId: who.appId, modelId: who.modelId, scope, state: failedState, reason: failure.reason, exhausted, to: nextC?.key ?? null, tier, continuity: continuity === null ? null : { hash: continuity.payload.hash, completed: continuity.payload.completed, remaining: continuity.payload.remaining, fileChanges: continuity.payload.fileChanges, tests: continuity.payload.tests.map((t) => ({ command: t.command, result: t.result })) } });
      if (plan !== null && plan.kind === "needs-approval" && needsApproval) {
        const msg = "Paused, approval needed: " + c.label + " stopped (" + reason.slice(0, 160) + "). The best available continuation is " + plan.to.key + " (level " + plan.to.level + "), " + plan.qualityDrop + " level(s) below " + c.level + (state.analysis?.critical === true ? " and this task is critical" : "") + ". Nothing was downgraded; the work done so far is saved on the task. Approve a lower-quality continuation, or wait for " + c.label + " to be available again.";
        this.router.forDecision(state.decision).noteDecisionExtra({ approval: { to: plan.to.key, qualityDrop: plan.qualityDrop, why: plan.why } });
        state.live?.()?.awaitingApproval(msg);
        state.current = null;
        yield { type: "thinking-delta", text: msg + "\n" };
        yield { type: "error", error: { kind: "invalid_request", detail: msg } };
        return;
      }
      state.current = null;
    }
  }

  /** The fallback plan for the candidate that just failed (fallback.ts), or null for small talk. */
  private planNext(state: RouteState, c: ModelCandidate, who: { appId: string; modelId: string | null }, scope: QuotaScope, reason: string): FallbackPlan | null {
    if (state.conversation === true || state.analysis === undefined) return null;
    const est = estimateUsage(state.analysis.complexity);
    const cands: FallbackCandidate[] = state.queue.map((q) => {
      const id = identityOf(q);
      const rest = this.router.restOf(q.key);
      const fit = this.fitOf(q, est)?.fit.fit;
      return { key: q.key, appId: id.appId, providerId: id.appId, modelId: id.modelId, level: q.level, available: rest === undefined, ...(rest !== undefined ? { unavailableReason: "resting: " + rest.reason } : {}), ...(fit !== undefined ? { quotaFit: fit } : {}) };
    });
    const failed: FailedParty = { appId: who.appId, providerId: who.appId, modelId: who.modelId, level: c.level, scope, reason: reason.slice(0, 200) };
    const task: FallbackTask = { minLevel: state.analysis.minLevel, plannedLevel: state.analysis.complexity, critical: state.analysis.critical };
    return planFallback(failed, cands, task, { excluded: [...(state.triedKeys ?? [])], approvedDowngrade: state.live?.()?.approvedDowngrade?.() === true });
  }

  /**
   * What the next candidate is told after a stop (fallback.ts): the user's request verbatim, what is done (never redone), what remains,
   * the file changes (from the live task's checkpoint marks when it has them, else from what the tool ledger shows), and why the app stopped.
   * Null when nothing had been done yet: the next candidate then simply gets the whole task.
   */
  private continuityFor(state: RouteState, c: ModelCandidate, who: { appId: string; modelId: string | null }, handoff: TaskHandoff | null, scope: QuotaScope, reason: string, cwd: string, guard: GuardRef = {}): { payload: ReturnType<typeof buildContinuity> } | null {
    if (state.analysis === undefined || handoff === null) return null;
    const live = state.live?.();
    const marks = live?.fileChanges() ?? null;
    const dedupe = (xs: string[]): string[] => [...new Set(xs.filter((x) => x.trim() !== ""))];
    const fileChanges = marks !== null && marks.length > 0 ? marks : handoff.modifiedFiles.filter((f) => f.status !== "failed").map((f) => ({ path: f.path, status: "modified" as const, ...(f.contentHash !== undefined ? { contentHash: f.contentHash } : {}) }));
    const payload = buildContinuity({
      taskId: handoff.taskId,
      originalRequest: state.analysis.request,
      approvedPrompt: { text: state.built?.text ?? "", hash: state.built?.hash ?? "", version: state.built?.version ?? "" },
      objective: state.analysis.objective,
      completed: dedupe([...handoff.completedSideEffects, ...handoff.plan.completed]),
      remaining: dedupe([...handoff.plan.pending, ...handoff.nextActions, ...(live?.extraRemaining?.() ?? []), ...deriveRemaining(state.analysis.request, [...handoff.completedSideEffects, ...handoff.plan.completed], fileChanges)]),
      fileChanges,
      diffs: this.diffsFor(live, guard),
      tests: handoff.tests.map((t) => ({ command: t.command, result: t.result })),
      sessionState: { sessionId: state.key, sessionStatus: this.sessionStatusOf(c, who.appId, cwd) },
      failed: { appId: who.appId, providerId: who.appId, modelId: who.modelId, scope, reason: reason.slice(0, 200) },
      workspace: { path: cwd, leaseFence: live?.fence() ?? null },
    });
    return { payload };
  }

  /** Diffs for the continuity payload: the harness's own checkpoint diffs (live task) first, then the CLI guard's folder snapshot for the paths not covered. Empty when neither exists. */
  private diffsFor(live: RouteLive | undefined, guard: GuardRef): Array<{ path: string; diff: string }> {
    const out: Array<{ path: string; diff: string }> = [];
    try {
      out.push(...(live?.diffs?.() ?? []));
    } catch { /* a diff that cannot be made is left out */ }
    try {
      if (guard.snap !== undefined) for (const d of snapshotDiffs(guard.snap)) if (!out.some((o) => o.path === d.path)) out.push(d);
    } catch { /* idem */ }
    return out.slice(0, 40);
  }

  /**
   * Whether the failed attempt's session is still there, asked of the connection where it can say (an ACP agent keeps a live session per
   * chat: acp-brain liveSessions). Every other way (one-shot CLI, API call, desktop window) has no session to ask: "unknown", not a guess.
   */
  private sessionStatusOf(c: ModelCandidate, appId: string, cwd: string): "live" | "expired" | "closed" | "unknown" {
    if (identityOf(c).transport !== "CLI-ACP") return "unknown";
    try {
      return liveSessions().some((s) => s.agentId === appId && s.cwd === cwd) ? "live" : "closed";
    } catch {
      return "unknown";
    }
  }

  private noteHandoff(state: RouteState, req: HarnessModelRequest, cwd: string, from: { appId: string; modelId: string | null }, reason: string): TaskHandoff | null {
    if (state.conversation === true || !hasWorkSoFar(req.messages)) return null;
    try {
      const handoff = buildHandoff({ sessionId: state.key, history: req.messages, workspaceRoot: cwd, from: { providerId: from.appId, modelId: from.modelId ?? "default" }, reason });
      state.handoffNote = "<handoff>\n" + renderHandoff(handoff) + "\n</handoff>";
      state.recordHandoff?.(handoff);
      return handoff;
    } catch { /* a handoff that can't be built never stops the fallback */ }
    return null;
  }

  /**
   * Makes a CLI candidate ready through its control (control.ts), the same way for every app: a fresh session named after the purpose
   * (the app's own name option, only when its help lists one), the chosen model and effort applied and verified, and whether Harness-Studio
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

  /** The policy and the record for same-agent repair rounds of one step: quota, rests and the user's limits are checked before each round. */
  private repairHooks(state: RouteState, c: ModelCandidate, who: { appId: string; modelId: string | null }): RepairHooks {
    return {
      allow: () => {
        if (state.conversation === true) return "small talk is never repaired";
        if (this.router.restOf(c.key) !== undefined) return c.label + " is resting";
        const stop = this.spendLimitReached(state);
        if (stop !== null) return "the user's token limit is reached";
        if (state.analysis !== undefined) {
          const fit = this.fitOf(c, estimateUsage(state.analysis.complexity))?.fit;
          if (fit !== undefined && fit.fit === "no") return "its known quota cannot hold another request (" + fit.blockers.slice(0, 2).join("; ") + ")";
        }
        return null;
      },
      onRound: (r) => {
        // A repair round is one more real request on this model and application: counted like any other call.
        if (this.quota !== null) {
          this.quota.record("model", c.key, Date.now(), { requests: 1, tokens: 0 });
          this.quota.record("application", who.appId, Date.now(), { requests: 1, tokens: 0 });
          this.quota.record("account", USER_LIMITS_SUBJECT, Date.now(), { requests: 1, tokens: 0 });
        }
        try {
          state.live?.()?.repairRound?.({ ...r, key: c.key, appId: who.appId, modelId: who.modelId });
        } catch { /* bookkeeping only */ }
      },
    };
  }

  private open(c: ModelCandidate, req: HarnessModelRequest, cwd: string, signal: AbortSignal, resolve: Resolve, guard: GuardRef = {}, sessionKey = "default", launch?: CliLaunch, repair?: RepairHooks): AsyncIterable<ProviderEvent> {
    if (c.kind !== "direct" && hasImages(req.messages)) {
      // Apps and command lines take text only.
      const go = (messages: HarnessModelRequest["messages"]) => this.open(c, { ...req, messages }, cwd, signal, resolve, guard, sessionKey, launch, repair);
      return (async function* () { yield* go(await imagesAsText(req.messages, pictureWords)); })();
    }
    if (c.kind === "direct") {
      const quota = this.quota;
      return (async function* () {
        const { adapter, model, auth } = await resolve(c.model.providerId, c.model.modelId);
        // The provider's documented rate-limit headers go into the ledger (evidence "provider-header"), at the model's own key.
        const withHook = quota === null ? auth : { ...auth, onRateLimit: (info: Parameters<QuotaLedger["observeRateLimit"]>[2]) => quota.observeRateLimit("model", c.key, info) };
        const messages = model.supportsVision ? req.messages : await imagesAsText(req.messages, pictureWords);
        yield* adapter.stream({ ...req, messages, model: model.id }, withHook, signal);
      })();
    }
    if (c.kind === "desktop-text") {
      const desktop = this.desktop;
      if (desktop === null) return (async function* (): AsyncGenerator<ProviderEvent> { yield { type: "error", error: { kind: "invalid_request", detail: "desktop apps are not available" } }; })();
      return desktop.stream(c.appId, req, signal, { whole: c.whole === true, project: cwd, ...(c.named === true ? { named: true } : {}), ...(sessionKey !== "default" ? { conversation: sessionKey } : {}) });
    }
    if (c.kind === "cli-text") {
      const way = c.acts ? { ...c.way, mayAct: true } : c.way;
      // An approval flag is applied only through wayMayAct + the user's file-access policy + the consent rule for high risk (approval-gate.ts).
      const gated: CliLaunch = {
        ...(launch ?? {}),
        approvalGate: () => gateApproval({ way: c.way, mayActDirectly: this.policy.mayActDirectly(c.agentId), consentHighRisk: this.consentHighRiskApproval, options: this.approvalOptions?.(c.agentId) ?? [] }),
      };
      const stream = (rq: HarnessModelRequest = req) =>
        this.cliRun !== undefined
          ? cliTextStream(c.agentId, c.modelId, rq, cwd, signal, this.cliRun, way, gated)
          : way.transport === "LOCAL-HTTP" && way.connector !== undefined
            ? connectorHttpStream(c.agentId, way, rq, cwd, signal)
            : way.transport === "LOCAL-HTTP"
            ? openCodeServerStream(c.modelId ?? "big-pickle", rq, cwd, signal, way.structured)
            : way.transport === "CLI-ACP"
              ? acpBrainStream(sessionKey, c.agentId, c.modelId, rq, cwd, signal)
              : way.transport === "MCP-SERVER" && way.file !== undefined
                ? mcpAgentStream(c.agentId, { file: way.file, args: way.args }, agentEnv(c.agentId, cwd), rq, cwd, signal)
                : way.transport === "PTY" && way.file !== undefined
                  ? ptyAgentStream(c.agentId, { file: way.file, args: way.args }, agentEnv(c.agentId, cwd), rq, cwd, signal)
                  : cliTextStream(c.agentId, c.modelId, rq, cwd, signal, this.cliRun, way, gated);
      // c.acts: the user allowed this agent direct file access, so a snapshot comes first. An agent that may not edit files itself
      // must answer with commands: a reply that only says what it will do is a failed step (defect D-1), so the next model takes it.
      // (An agent that may edit is judged by the real diff instead.)
      return c.acts
        ? guarded(() => stream(), cwd, c.label, guard)
        : withRepair((rq, said) => guardIntentOnly(stream(rq), rq, said), req, { max: this.repairRounds, ...(repair !== undefined ? { hooks: repair } : {}) });
    }
    // The whole task, done by the agent itself: snapshot first, the real diff after.
    return guarded(() => this.router.route(req.messages, cwd, "edit", signal, { only: (id) => this.mayDoWholeTask(id) }), cwd, c.label, guard);
  }
}

/** How far behind the best one an application may be for the routing brain's taste to put it first. */
const TASTE_POINTS = 8;

/**
 * The brain sees names only: not that an app is slow, failing or weaker. Its choice counts when the user named the application, or when
 * the ranking (level, speed, past runs) has it about as high as the best one.
 */
export function mayPutFirst(queue: ReadonlyArray<ModelCandidate>, app: string, prompt: string): boolean {
  const of = queue.filter((q) => identityOf(q).appId === app);
  if (of.length === 0) return false;
  const words = [app.replace(/^found-/, ""), ...of.map((q) => q.label.split(/ [\u00b7(]/)[0]!)].map((w) => w.toLowerCase().trim()).filter((w) => w.length >= 3);
  if (words.some((w) => prompt.toLowerCase().includes(w))) return true;
  return Math.max(...of.map((q) => q.score)) >= queue[0]!.score - TASTE_POINTS;
}

/** How long a desktop app whose own service failed is not tried again (it grows with every further failure). */
const DESKTOP_BUSY_REST_MS = 10 * 60_000;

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
  /** The folder copy taken before the agent ran (its diffs feed the continuity payload). */
  snap?: Snapshot;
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
    yield { type: "error", error: { kind: "invalid_request", detail: "Harness-Studio could not copy the folder before letting " + who + " edit it (" + (e as Error).message + "), so it was not run." } };
    return;
  }
  ref.snap = snap;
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
