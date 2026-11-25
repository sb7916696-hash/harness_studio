import { createHash } from "node:crypto";
import { validateDecisionResultV2 } from "openclaw/plugin-sdk/decisions";
import type {
  DecisionAnswerV2,
  DecisionBatchV2,
  DecisionProviderV2,
  ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import {
  ERROR_CLASSES,
  INTENTS,
  LEVELS,
  MAX_APPLICATIONS,
  TIMES,
  UNCLEAR_KINDS,
  VciWorkerError,
  parseErrorReply,
  parseRouteReply,
  type DecidePayload,
  type WorkerAnswer,
} from "./protocol.js";
import {
  LEGACY_REASON,
  classifyWorkerError,
  type FailureCause,
  type FailureRecord,
} from "./causes.js";
import type { VciWorkerClient } from "./worker-client.js";

/** After this many consecutive `unreachable` failures the provider answers `circuit_open` at once (no worker start) for the cooldown. */
const BREAKER_THRESHOLD = 2;
const BREAKER_COOLDOWN_MS = 10_000;

export const PROVIDER_ID = "vci-router";
/** Answer to `unclear` when the request is clear, and to `application` when none is named. */
export const CLEAR = "clear";
export const NONE = "none";

/** Fixed label sets. The rubric lives in the worker model, so question text is never sent. */
const FIXED_LABELS = {
  intent: INTENTS,
  level: LEVELS,
  time: TIMES,
  unclear: [...UNCLEAR_KINDS, CLEAR],
  error_class: ERROR_CLASSES,
} as const;
const ROUTE_QUESTIONS = ["intent", "level", "time", "unclear", "application"] as const;
const MAX_LABEL = 64;

type Plan = {
  payload: DecidePayload;
  /** Offered application labels in the order sent to the worker. */
  applications: readonly string[];
  questionIds: Readonly<Record<string, string>>;
};

function sameLabels(offered: readonly string[], expected: readonly string[]): boolean {
  return offered.length === expected.length && expected.every((label) => offered.includes(label));
}

/**
 * Maps a typed batch onto one worker request: route facts (intent, level, time, unclear,
 * application) share one `route` request; `error_class` is its own `error` request.
 * Returns undefined for anything else: the model is never asked a question it was not trained for.
 */
function plan(batch: DecisionBatchV2): Plan | undefined {
  if (batch.state.type !== "text" || !batch.state.text.trim()) {
    return undefined;
  }
  const ids = Object.keys(batch.questions);
  const questionIds: Record<string, string> = {};
  let applications: string[] = [];
  let hasError = false;
  let hasRoute = false;
  for (const id of ids) {
    const question = batch.questions[id];
    if (question?.type !== "choice") {
      return undefined;
    }
    const labels = Object.keys(question.criteria);
    if (id === "application") {
      applications = labels.filter((label) => label !== NONE);
      if (
        applications.length === labels.length ||
        applications.length < 1 ||
        applications.length > MAX_APPLICATIONS ||
        applications.some((label) => label.length > MAX_LABEL)
      ) {
        return undefined;
      }
    } else if (
      !(id in FIXED_LABELS) ||
      !sameLabels(labels, FIXED_LABELS[id as keyof typeof FIXED_LABELS])
    ) {
      return undefined;
    }
    hasError ||= id === "error_class";
    hasRoute ||= (ROUTE_QUESTIONS as readonly string[]).includes(id);
    questionIds[id] = id;
  }
  if (ids.length === 0 || hasError === hasRoute) {
    return undefined;
  }
  const text = batch.state.text;
  const payload: DecidePayload = hasError
    ? { task: "error", error: { text } }
    : {
        task: "route",
        request: text,
        ...(applications.length > 0 ? { candidates: applications.map((app) => ({ app })) } : {}),
      };
  return { payload, applications, questionIds };
}

/** Returns undefined when the worker's reply does not cover the questions that were asked. */
function answers(
  { payload, applications, questionIds }: Plan,
  reply: unknown,
): Record<string, DecisionAnswerV2> | undefined {
  const choice = (value: string): DecisionAnswerV2 => ({ type: "choice", choice: value });
  if (payload.task === "error") {
    const errorClass = parseErrorReply(reply);
    return errorClass ? { error_class: choice(errorClass) } : undefined;
  }
  const facts = parseRouteReply(reply);
  if (!facts) {
    return undefined;
  }
  const named = typeof facts.named === "number" ? applications[facts.named] : NONE;
  if (named === undefined) {
    return undefined;
  }
  const values: Record<string, string> = {
    intent: facts.intent,
    level: facts.level,
    time: facts.time,
    unclear: facts.unclear ?? CLEAR,
    application: named,
  };
  return Object.fromEntries(
    Object.keys(questionIds).flatMap((id) => (id in values ? [[id, choice(values[id]!)]] : [])),
  );
}

function metadata(answer: WorkerAnswer) {
  return {
    ...(answer.backend === undefined ? {} : { backend: answer.backend }),
    ...(answer.model === undefined ? {} : { workerModel: answer.model }),
    ...(answer.latencyMs === undefined ? {} : { latencyMs: answer.latencyMs }),
  };
}

export function createVciProvider(
  client: Pick<VciWorkerClient, "decide"> | undefined,
  options: {
    requestTimeoutMs: number;
    warn: (message: string) => void;
    /** Receives one record per failure (cause, legacy reason, request key). Never the request text. */
    record?: (record: FailureRecord) => void;
    breaker?: { threshold?: number; cooldownMs?: number; now?: () => number };
  },
): DecisionProviderV2 {
  let warnedUnconfigured = false;
  const threshold = options.breaker?.threshold ?? BREAKER_THRESHOLD;
  const cooldownMs = options.breaker?.cooldownMs ?? BREAKER_COOLDOWN_MS;
  const clock = options.breaker?.now ?? Date.now;
  let unreachableRun = 0;
  let openUntil = 0;
  return {
    id: PROVIDER_ID,
    contractVersion: 2,
    provider: {
      label: "VCI Router",
      auth: [],
      authScope: "plugin",
      // This local marker satisfies the common auth contract; it never reaches a network.
      resolveSyntheticAuth: () => ({
        apiKey: "vci-router-local",
        source: "vci-router plugin",
        mode: "api-key",
      }),
    },
    async evaluate(batch, context): Promise<ProviderDecisionOutcomeV2> {
      context.signal.throwIfAborted();
      const started = clock();
      const key = createHash("sha256")
        .update(batch.state.type === "text" ? batch.state.text : "")
        .digest("hex")
        .slice(0, 16);
      // `reason` is the legacy host reason (unchanged); `cause` is the distinct one, additive. workerCode is a short protocol token.
      const unavailable = (cause: FailureCause, workerCode?: string) => {
        const reason = LEGACY_REASON[cause];
        if (cause === "unreachable") {
          unreachableRun += 1;
          if (unreachableRun >= threshold) {
            openUntil = clock() + cooldownMs;
          }
        } else if (cause !== "circuit_open") {
          unreachableRun = 0;
        }
        options.record?.({
          at: Date.now(),
          key,
          cause,
          reason,
          ...(workerCode ? { workerCode } : {}),
          latencyMs: clock() - started,
        });
        return { status: "unavailable", reason, cause } as unknown as ProviderDecisionOutcomeV2;
      };
      if (!client) {
        if (!warnedUnconfigured) {
          warnedUnconfigured = true;
          options.warn(
            "VCI router worker is not configured: set cwd, backend and model under plugins.entries.vci-router.config.",
          );
        }
        return unavailable("unreachable", "not_configured");
      }
      const request = plan(batch);
      if (!request || (context.reasoning !== undefined && context.reasoning !== "auto")) {
        return unavailable("unsupported");
      }
      if (clock() < openUntil) {
        return unavailable("circuit_open");
      }
      const timeoutMs = Math.min(
        options.requestTimeoutMs,
        Math.floor(context.deadlineMonotonicMs - performance.now()),
      );
      if (timeoutMs <= 0) {
        return unavailable("timeout", "deadline");
      }
      if (!context.isAdmissible()) {
        return unavailable("unreachable", "not_admissible");
      }
      try {
        const answer = await client.decide(request.payload, {
          signal: context.signal,
          timeoutMs,
          isAdmissible: context.isAdmissible,
        });
        context.signal.throwIfAborted();
        const values = answers(request, answer.reply);
        const result = values && {
          model: context.model.id,
          answers: values,
          metadata: metadata(answer),
        };
        // An invalid or incomplete reply is never repaired or guessed: the caller falls back.
        if (result && validateDecisionResultV2(batch, result)) {
          unreachableRun = 0;
          return { status: "ok", result };
        }
        return unavailable("invalid_reply", "reply_not_accepted");
      } catch (error) {
        context.signal.throwIfAborted();
        if (error instanceof VciWorkerError) {
          const cause = classifyWorkerError(error);
          if (cause === "unreachable" && (error.code === "unavailable" || error.code === "crashed")) {
            options.warn(
              "VCI router worker is not available. Check python, cwd, backend and model in the plugin configuration.",
            );
          }
          return unavailable(cause, error.workerCode ?? error.code);
        }
        return unavailable("invalid_reply", "unexpected_error");
      }
    },
  };
}
