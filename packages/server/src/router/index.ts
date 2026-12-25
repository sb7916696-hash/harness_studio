import crypto from "node:crypto";
/**
 * The router as a model the session can pick: "Universal Router · Auto". A session on it sends
 * each prompt through the router to a model on this device, which does the work in the folder.
 */
import type { HarnessModelRequest, ModelInfo, ProviderAdapter, ProviderAuthContext, ProviderEvent } from "@harness-studio/providers";
import type { TaskHandoff } from "@harness-studio/harness";
import type { ModelRouter, Resolve, RouteLive, RouteState } from "./models.js";

export { Router, envelopeFor, type Attempt, type Candidate, type Decision, type RouterHooks } from "./router.js";
export { LEVEL_TABLE, LEVELS, deriveLevel, levelResolver, levelToWire, type Level, type LevelResult, type BenchmarkScorer } from "./levels.js";
export { ratePrompt, type Difficulty, type Rating } from "./rate.js";
export { RouterSettings, type ThinkingChoice } from "./settings.js";
export type { Transport } from "./transports.js";
export { ModelRouter, type RouteLive, type RouteAttemptFailure, type DirectModel, type ModelCandidate, type ModelSource, type Resolve } from "./models.js";
export { textModePrompt, parseReply, parseStructured, cliTextStream, type Way } from "./cli-text.js";
export { Connections, waysFromHelp, tryWay, type Connection, type WayOption } from "./connect.js";

import { closeBrainsOf } from "./acp-brain.js";

/** The model a session picks to use the router: "router" / "auto". */
export const ROUTER_PROVIDER = "router";

/** A model id that means "the router, but only this app": the user picked the app by hand. */
const APP_PREFIX = "app:";
export const appModelId = (appId: string): string => APP_PREFIX + appId;
export const appOfModelId = (modelId: string | null | undefined): string | null => (modelId?.startsWith(APP_PREFIX) === true && modelId.length > APP_PREFIX.length ? modelId.slice(APP_PREFIX.length) : null);

export class RouterAdapter implements ProviderAdapter {
  readonly id = ROUTER_PROVIDER as never;
  readonly displayName = "Universal Router";
  readonly capabilities = { vision: false, thinking: true, tools: true, batch: false };
  /** The model doing the prompt in progress, kept across its steps. */
  private readonly state: RouteState;

  constructor(
    private readonly router: ModelRouter, 
    private readonly cwd: string, 
    private readonly resolve: Resolve, 
    recordHandoff?: (handoff: TaskHandoff) => void, 
    live?: () => RouteLive | undefined,
    onlyApp: string | null = null
  ) {
    this.state = { key: crypto.randomUUID(), current: null, queue: [], rating: null, resolve, ...(recordHandoff !== undefined ? { recordHandoff } : {}), ...(live !== undefined ? { live } : {}), ...(onlyApp !== null ? { onlyApp } : {}) };
  }

  /** Harness-Studio runs the tools, so the router is a model that takes them. */
  static model(modelId = "auto", contextWindow = 128_000): ModelInfo {
    return { provider: ROUTER_PROVIDER as never, id: modelId, contextWindow, maxOutputTokens: 0, supportsVision: false, supportsTools: true, supportsThinking: true, source: "config" } as ModelInfo;
  }

  async listModels(): Promise<ModelInfo[]> {
    return [RouterAdapter.model()];
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number }> {
    return { ok: true, latencyMs: 0 };
  }

  /** A subagent's own: its difficulty, its model and its live conversation are not those of the agent that started it. */
  forChild(): RouterAdapter {
    return new RouterAdapter(this.router, this.cwd, this.resolve, undefined, undefined, this.state.onlyApp ?? null);
  }

  release(): void {
    void closeBrainsOf(this.state.key);
  }

  /** The loop's way to say the current model is stuck: the next one takes over the same task. */
  moveOn(reason: string): boolean {
    return this.router.moveOn(this.state, reason);
  }

  stream(req: HarnessModelRequest, _ctx: ProviderAuthContext, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    return this.router.stream(this.state, req, this.cwd, signal);
  }
}