/**
 * Asks the local brain model (the llama-server OpenClaw uses) which of a few safe options moves a task forward. It only picks a
 * number from the list it is given; anything else means "no choice".
 */
import { resolveLocalEndpoint, type EndpointSources } from "../local-endpoint.js";

export async function brainChoice(goal: string, options: string[], deps: { sources?: EndpointSources; fetchFn?: typeof fetch; timeoutMs?: number } = {}): Promise<number | null> {
  const found = await resolveLocalEndpoint(deps.sources ?? {});
  if (found.endpoint === null) return null;
  const list = options.map((o, i) => i + 1 + ". " + o.slice(0, 80)).join("\n");
  const res = await (deps.fetchFn ?? fetch)(found.endpoint.baseUrl.replace(/\/$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "system", content: "You operate a desktop app. Answer with only the number of the option." }, { role: "user", content: "Goal: " + goal + "\nButtons on screen:\n" + list }], temperature: 0, max_tokens: 6 }),
    signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const n = Number(/\d+/.exec(body.choices?.[0]?.message?.content ?? "")?.[0]);
  return Number.isInteger(n) && n >= 1 && n <= options.length ? n - 1 : null;
}
