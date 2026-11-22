/**
 * scripts/mock-llm-server.mjs — OpenAI-wire-compatible fixture server used by
 * the phase gates and parity tests (no live LLM credits on this machine).
 *
 * Scenarios (chosen by model name "mock/<scenario>" or x-mock-scenario header):
 *   text        — text deltas → finish stop → usage (empty-choices usage chunk)
 *   tool        — tool_call streamed in argument fragments → finish tool_calls → usage
 *   reasoning   — reasoning_content (thinking) deltas → content → finish stop
 *   error       — HTTP 429 with Retry-After (transport-level, pre-stream)
 *   unauth      — same as text but rejects missing bearer token with 401 (default behavior)
 *
 * Usage: in-process `createMockLlmServer()` (ephemeral port), or standalone
 * `node scripts/mock-llm-server.mjs [port]`.
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sse(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
}

function send(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function chunk(delta, extra = {}) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    model: "mock",
    choices: [{ index: 0, delta, finish_reason: null }],
    ...extra,
  };
}

export function createMockLlmServer(port = 0) {
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/v1/models") {
    if (!hasBearer(req)) return json(res, 401, { error: { message: "missing bearer token", code: "401" } });
    return json(res, 200, {
      data: [
        { id: "mock-large", object: "model" },
        { id: "mock-mini", object: "model" },
      ],
    });
  }

  if (url.pathname !== "/v1/chat/completions") {
    return json(res, 404, { error: { message: `no route ${url.pathname}`, code: "404" } });
  }

  let body;
  const chunks = [];
  for await (const part of req) chunks.push(part);
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return json(res, 400, { error: { message: "invalid JSON body", code: "400" } });
  }

  if (!hasBearer(req)) return json(res, 401, { error: { message: "missing bearer token", code: "401" } });

  const model = String(body.model ?? "");
  const scenario =
    String(req.headers["x-mock-scenario"] ?? "") ||
    (model.startsWith("mock/") ? model.slice(5) : "text");

  if (scenario === "error") {
    return json(res, 429, { error: { message: "rate limited (mock)", code: "429" } }, { "retry-after": "2" });
  }
  if (scenario === "credits") {
    return json(res, 402, {
      error: {
        message: "Insufficient credits. This account never purchased credits.",
        code: 402,
        metadata: {
          limit_source: "openrouter_credits",
          remedy_hint: "Add credits at https://openrouter.ai/settings/credits",
        },
      },
    });
  }
  if (!["text", "tool", "reasoning"].includes(scenario)) {
    return json(res, 400, { error: { message: `unknown scenario: ${scenario}`, code: "400" } });
  }

  sse(res);
  res.write(": keep-alive comment before first event\n\n");

  if (scenario === "text") {
    send(res, chunk({ role: "assistant", content: "Hello" }));
    await sleep(5);
    send(res, chunk({ content: " world" }));
    send(res, chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    send(res, { id: "chatcmpl-mock", choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } });
  } else if (scenario === "tool") {
    send(res, chunk({
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_mock_1", function: { name: "get_weather", arguments: "" } }],
    }));
    // arguments stream in fragments to exercise accumulation across deltas
    send(res, chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":"Par' } }] }));
    send(res, chunk({ tool_calls: [{ index: 0, function: { arguments: 'is","unit":"c"}' } }] }));
    send(res, chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    send(res, { id: "chatcmpl-mock", choices: [], usage: { prompt_tokens: 30, completion_tokens: 8 } });
  } else if (scenario === "reasoning") {
    send(res, chunk({ role: "assistant", reasoning_content: "Let me think" }));
    send(res, chunk({ reasoning_content: " step by step." }));
    send(res, chunk({ content: "Answer: 4" }));
    send(res, chunk({}, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    send(res, { id: "chatcmpl-mock", choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } });
  }

  res.write("data: [DONE]\n\n");
  res.end();
}

function hasBearer(req) {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") && auth.length > 7;
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

// Standalone only: node scripts/mock-llm-server.mjs [port]
// (must NOT fire when the module is imported by tests)
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const port = Number(process.argv[2] ?? 4748) || 4748;
  const server = await createMockLlmServer(port);
  console.log(`[mock-llm-server] listening on http://127.0.0.1:${server.address().port}`);
}
