/**
 * A FAKE OpenClaw Gateway (node http, loopback) that implements the documented shapes only:
 *  - GET /healthz (no auth), GET /v1/models, POST /tools/invoke (404 when the tool is not allowed),
 *  - POST /v1/chat/completions (stream or not; tool_calls first, then the final answer after a role:"tool" result).
 * It records every request so tests can check headers and bodies. Nothing here is the real Gateway.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export interface FakeGatewayOptions {
  token?: string;
  /** Tools /tools/invoke knows; others answer 404. */
  allowedTools?: string[];
  /** Answers for decision_evaluate: question id -> label. Receives the request args. */
  decide?: (args: { state: unknown; questions: Record<string, { criteria: Record<string, unknown> }> }) => Record<string, string | null>;
  /** How the answers are wrapped in `result`. */
  shape?: "plain" | "nested" | "content-text" | "details" | "details-unavailable" | "unavailable" | "garbage" | "garbage-body";
  /** Delay before answering /tools/invoke (ms). */
  invokeDelayMs?: number;
  /** For this long after the gateway starts, /tools/invoke answers what the real Gateway does while the agent is starting: HTTP 400 "Agent brain has not completed startup inspection". */
  startingForMs?: number;
  /** The backend echoes this text in an error body (to prove it is scrubbed). */
  leakInErrors?: string;
  /** The chat tool call: name and arguments. */
  chatToolCall?: { name: string; args: Record<string, unknown> };
}

export interface FakeGateway {
  url: string;
  token: string;
  requests: Recorded[];
  close(): Promise<void>;
}

export function wrapAnswers(answers: Record<string, string | null>, shape: NonNullable<FakeGatewayOptions["shape"]>): unknown {
  const typed = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, { type: "choice", choice: v, probabilities: v === null ? {} : { [v]: 1 } }]));
  switch (shape) {
    case "plain": return { answers: typed };
    case "nested": return { status: "ok", result: { answers: typed, model: "fake/decider" } };
    case "content-text": return { content: [{ type: "text", text: JSON.stringify({ status: "ok", result: { answers: typed } }) }] };
    // What a real Gateway returned (observed live): content[].text holds the JSON, details holds the same object.
    case "details": {
      const d = { status: "ok", result: { model: "routing-facts", answers: typed }, provenance: { providerId: "vci-router" } };
      return { content: [{ type: "text", text: JSON.stringify(d) }], details: d };
    }
    case "details-unavailable": {
      const d = { status: "unavailable", reason: "deadline", guidance: "The evaluation exceeded its deadline." };
      return { content: [{ type: "text", text: JSON.stringify(d) }], details: d };
    }
    case "unavailable": return { status: "unavailable", reason: "overloaded" };
    case "garbage": return { hello: "world" };
    case "garbage-body": return null;
  }
}

export async function startFakeGateway(opts: FakeGatewayOptions = {}): Promise<FakeGateway> {
  const token = opts.token ?? "test-token-0123456789";
  const requests: Recorded[] = [];
  const bornAt = Date.now();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try { body = raw === "" ? undefined : JSON.parse(raw); } catch { /* keep the raw text */ }
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const send = (status: number, payload: unknown, type = "application/json"): void => {
        res.writeHead(status, { "content-type": type });
        res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
      };
      if (req.url === "/healthz") return send(200, "ok", "text/plain");
      if (req.headers.authorization !== "Bearer " + token) return send(401, { error: { message: "Unauthorized" } });
      if (req.url === "/v1/models" && req.method === "GET") {
        if (opts.leakInErrors !== undefined) return send(500, { error: { message: "internal: " + opts.leakInErrors } });
        return send(200, { object: "list", data: [{ id: "openclaw", object: "model" }, { id: "openclaw/default", object: "model" }] });
      }
      if (req.url === "/tools/invoke" && req.method === "POST") {
        const b = body as { tool?: string; args?: { state: unknown; questions: Record<string, { criteria: Record<string, unknown> }> } };
        if (opts.startingForMs !== undefined && Date.now() - bornAt < opts.startingForMs) return send(400, { ok: false, error: { type: "invalid_request_error", message: "Agent brain has not completed startup inspection" } });
        if (!(opts.allowedTools ?? ["decision_evaluate"]).includes(b.tool ?? "")) return send(404, { error: { message: "Tool not available", type: "not_found" } });
        if (opts.leakInErrors !== undefined) return send(500, { ok: false, error: { type: "tool_error", message: "boom " + opts.leakInErrors } });
        const respond = (): void => {
          if (opts.shape === "garbage-body") return send(200, "not json at all", "text/plain");
          const answers = (opts.decide ?? defaultDecide)(b.args!);
          send(200, { ok: true, result: wrapAnswers(answers, opts.shape ?? "nested") });
        };
        if (opts.invokeDelayMs !== undefined) setTimeout(respond, opts.invokeDelayMs);
        else respond();
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") return chat(body as ChatBody, res);
      send(404, { error: { message: "not found" } });
    });
  });

  function chat(b: ChatBody, res: http.ServerResponse): void {
    const last = b.messages[b.messages.length - 1];
    const call = opts.chatToolCall ?? { name: "Echo", args: { text: "ping" } };
    const toolTurn = last?.role === "tool";
    const lines: unknown[] = toolTurn
      ? [
          { choices: [{ index: 0, delta: { role: "assistant", content: "The tool said: " } }] },
          { choices: [{ index: 0, delta: { content: String(last!.content) } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 11, completion_tokens: 5 } },
        ]
      : [
          { choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: call.name, arguments: "" } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(call.args).slice(0, 5) } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(call.args).slice(5) } }] } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          { choices: [], usage: { prompt_tokens: 20, completion_tokens: 7 } },
        ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const l of lines) res.write("data: " + JSON.stringify(l) + "\n\n");
    res.write("data: [DONE]\n\n");
    res.end();
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: "http://127.0.0.1:" + port,
    token,
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

interface ChatBody {
  model: string;
  stream?: boolean;
  messages: Array<{ role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown }>;
  tools?: unknown[];
}

/** A tiny keyword "model": enough to drive the brain end to end. */
export function defaultDecide(args: { state: unknown; questions: Record<string, { criteria: Record<string, unknown> }> }): Record<string, string | null> {
  // The real plugin takes a plain-text state; its question ids are intent, level, time, unclear, application and error_class.
  const text = String(args.state ?? "").toLowerCase();
  if (args.questions.error_class !== undefined) {
    return { error_class: /rate limit/.test(text) ? "rate_limited" : /quota/.test(text) ? "quota_exhausted" : /api key|401/.test(text) ? "auth" : "other" };
  }
  const named = Object.keys(args.questions.application?.criteria ?? {}).find((k) => k !== "none" && text.includes("use " + k));
  return {
    intent: /fix|bug|fail/.test(text) ? "bug_fix" : /^(hi|hello)/.test(text) ? "conversation" : "feature_development",
    level: /whole|entire|large/.test(text) ? "hard" : /typo|small/.test(text) ? "easy" : "medium",
    time: "medium",
    unclear: "clear",
    application: named ?? "none",
  };
}
