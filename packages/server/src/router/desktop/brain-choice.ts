/**
 * Asks the local brain model to pick one of a few options: through the OpenClaw Gateway when it can be asked, else from the
 * llama-server OpenClaw uses. It only picks a number from the list it is given; anything else means "no choice".
 */
import { resolveLocalEndpoint, type EndpointSources } from "../local-endpoint.js";

export interface BrainDeps {
  sources?: EndpointSources;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** The Gateway's answer, or undefined when it cannot be asked (then the model server is asked itself). */
  gateway?: Judge | undefined;
  /** The same, asked last. */
  fallback?: Judge | undefined;
}

export type Judge = (system: string, question: string, options: string[]) => Promise<number | undefined>;

let gateway: Judge | undefined;
/** The server wires OpenClaw in here (context.ts). */
export function setJudgeGateway(judge: Judge | undefined): void {
  gateway = judge;
}

let fallback: Judge | undefined;
/** Who is asked when neither the Gateway nor a model on this computer can answer: the user's own provider key (context.ts). */
export function setJudgeFallback(judge: Judge | undefined): void {
  fallback = judge;
}

/** The index of the option the model names, or null (no model, no answer, or a number outside the list). */
export async function brainPick(system: string, question: string, options: string[], deps: BrainDeps = {}): Promise<number | null> {
  const through = deps.gateway ?? gateway;
  const answered = await through?.(system, question, options).catch(() => undefined);
  if (answered !== undefined) return Number.isInteger(answered) && answered >= 0 && answered < options.length ? answered : null;
  const found = await resolveLocalEndpoint(deps.sources ?? {});
  if (found.endpoint === null) {
    const n = await (deps.fallback ?? fallback)?.(system, question, options).catch(() => undefined);
    return n !== undefined && Number.isInteger(n) && n >= 0 && n < options.length ? n : null;
  }
  const list = options.map((o, i) => i + 1 + ". " + o.slice(0, 200)).join("\n");
  const res = await (deps.fetchFn ?? fetch)(found.endpoint.baseUrl.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "system", content: system }, { role: "user", content: question + "\n" + list }], temperature: 0, max_tokens: 6 }),
    signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const n = Number(/\d+/.exec(body.choices?.[0]?.message?.content ?? "")?.[0]);
  return Number.isInteger(n) && n >= 1 && n <= options.length ? n - 1 : null;
}

/** Which button moves an app towards the goal. */
export function brainChoice(goal: string, options: string[], deps: BrainDeps = {}): Promise<number | null> {
  return brainPick("You operate a desktop app. Answer with only the number of the option.", "Goal: " + goal + "\nButtons on screen:", options.map((o) => o.slice(0, 80)), deps);
}
