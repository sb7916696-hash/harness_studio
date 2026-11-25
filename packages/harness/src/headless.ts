/**
 * Headless (`-p`) helpers, built from the public "headless / Agent SDK" docs:
 * what a print-mode run reads (a prompt argument, piped stdin, or
 * `--input-format stream-json` user messages) and the machine-readable result
 * and init records (`--output-format json|stream-json`).
 *
 * Pure functions only, so they are unit-testable without a provider.
 */

export interface HeadlessUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface PricedModel {
  id: string;
  inputCostPerMTok?: number;
  outputCostPerMTok?: number;
}

/** USD for one run; null when the model's price is unknown (never a guess). */
export function costUsd(usage: HeadlessUsage, model: PricedModel): number | null {
  if (model.inputCostPerMTok === undefined || model.outputCostPerMTok === undefined) return null;
  return (usage.inputTokens * model.inputCostPerMTok + usage.outputTokens * model.outputCostPerMTok) / 1_000_000;
}

/** Prompt = piped stdin (if any) followed by the argument, like `cat f | thevel -p "explain"`. */
export function combinePrompt(argument: string, stdinText: string): string {
  const piped = stdinText.replace(/\r\n/g, "\n").trim();
  const arg = argument.trim();
  if (piped === "") return arg;
  if (arg === "") return piped;
  return piped + "\n\n" + arg;
}

/**
 * `--input-format stream-json`: one JSON object per line. User messages
 * (`{"type":"user","message":{"role":"user","content":"..."}}`) become the prompt;
 * other record types are ignored. Returns the prompts in order.
 */
export function parseStreamJsonInput(text: string): { prompts: string[]; errors: string[] } {
  const prompts: string[] = [];
  const errors: string[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      errors.push("line " + String(index + 1) + " is not JSON");
      continue;
    }
    if (typeof record !== "object" || record === null) continue;
    const r = record as { type?: unknown; message?: { content?: unknown } };
    if (r.type !== "user") continue;
    const content = r.message?.content;
    if (typeof content === "string") prompts.push(content);
    else if (Array.isArray(content)) {
      const textParts = content
        .map((part) => (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
        .filter((t) => t !== "");
      if (textParts.length > 0) prompts.push(textParts.join("\n"));
    }
  }
  return { prompts, errors };
}

export type ResultSubtype = "success" | "error_max_turns" | "error_max_budget_usd" | "error_during_execution";

export interface ResultRecordInput {
  status: "success" | "guard" | "cancelled" | "error" | "max_turns";
  finalText: string;
  sessionId: string;
  turns: number;
  durationMs: number;
  usage: HeadlessUsage;
  costUsd: number | null;
  budgetExceeded?: boolean;
  error?: string;
}

/** The documented shape of the final `result` record. */
export function resultRecord(input: ResultRecordInput): Record<string, unknown> {
  const subtype: ResultSubtype =
    input.budgetExceeded === true ? "error_max_budget_usd"
    : input.status === "success" ? "success"
    : input.status === "max_turns" ? "error_max_turns"
    : "error_during_execution";
  return {
    type: "result",
    subtype,
    is_error: subtype !== "success",
    result: input.finalText,
    ...(input.error !== undefined ? { error: input.error } : {}),
    session_id: input.sessionId,
    num_turns: input.turns,
    duration_ms: input.durationMs,
    total_cost_usd: input.costUsd,
    usage: { input_tokens: input.usage.inputTokens, output_tokens: input.usage.outputTokens },
  };
}

/** First record of a `stream-json` run. */
export function initRecord(input: { sessionId: string; model: string; cwd: string; permissionMode: string; tools: string[] }): Record<string, unknown> {
  return {
    type: "system",
    subtype: "init",
    session_id: input.sessionId,
    model: input.model,
    cwd: input.cwd,
    permissionMode: input.permissionMode,
    tools: input.tools,
  };
}

/** `--max-budget-usd`: true once a known cost has passed the cap. Unknown prices never trip it. */
export function overBudget(cost: number | null, cap: number | undefined): boolean {
  return cap !== undefined && cost !== null && cost > cap;
}

/** `--mcp-config` and `--settings` accept a file path or inline JSON. */
export function parseJsonOrFile(value: string, readFile: (p: string) => string): Record<string, unknown> {
  const text = value.trim().startsWith("{") ? value : readFile(value);
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("expected a JSON object");
  return parsed as Record<string, unknown>;
}

/**
 * Reads piped stdin. With `idleMs` set, gives up when nothing arrives in that time
 * (a terminal or an open-but-silent pipe), so `thevel -p "task"` never hangs on stdin.
 */
export function readStdin(idleMs?: number, stream: NodeJS.ReadableStream = process.stdin): Promise<string> {
  const tty = (stream as { isTTY?: boolean }).isTTY === true;
  if (tty) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    let got = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      stream.removeAllListeners("data");
      stream.removeAllListeners("end");
      stream.removeAllListeners("error");
      (stream as { pause?: () => void }).pause?.();
      resolve(data);
    };
    if (idleMs !== undefined) timer = setTimeout(() => { if (!got) finish(); }, idleMs);
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string | Buffer) => { got = true; data += String(chunk); });
    stream.on("end", finish);
    stream.on("error", finish);
  });
}
