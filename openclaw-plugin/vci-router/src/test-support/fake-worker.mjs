// Fake worker for offline tests. Speaks the harness worker protocol; no model involved.
// Usage: node fake-worker.mjs <mode> [argument]
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [mode = "ok", argument = ""] = process.argv.slice(2);

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (mode === "no-ready") {
  process.exit(3);
}
if (mode === "never-ready") {
  setInterval(() => {}, 1000);
} else if (mode === "garbage-ready") {
  process.stdout.write("Loading model...\n");
} else {
  send({ op: "ready", backend: "fake", model: "fake-model" });
}

function routeReply(text, candidates) {
  const lower = text.toLowerCase();
  const named = candidates.findIndex((candidate) => lower.includes(candidate.app.toLowerCase()));
  return {
    kind: "route",
    intent: lower.includes("fix") ? "bug_fix" : "unclear",
    level: "easy",
    time: "short",
    ...(lower.includes("fix") ? {} : { unclear: "ambiguous_request" }),
    named: named === -1 ? "absent" : named,
  };
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.op === "shutdown") {
    process.exit(0);
  }
  if (request.op !== "decide") {
    return send({ id: request.id, ok: true });
  }
  process.stderr.write("fake worker handled a request\n");
  if (mode === "garbage") {
    return process.stdout.write("this is not json\n");
  }
  if (mode === "wrong-id") {
    return send({ id: "other", ok: true, reply: {} });
  }
  if (mode === "hang") {
    return undefined;
  }
  if (mode === "crash-always") {
    process.exit(1);
  }
  if (mode === "crash-once" && !existsSync(argument)) {
    writeFileSync(argument, "crashed");
    process.exit(1);
  }
  if (mode === "ok-false") {
    return send({ id: request.id, ok: false, error: { code: argument, message: "failed" } });
  }
  if (mode === "invalid-reply") {
    return send({
      id: request.id,
      ok: true,
      reply: { kind: "route", intent: "poetry", level: "easy", time: "short" },
    });
  }
  const reply =
    request.task === "error"
      ? { kind: "error", class: request.error.text.includes("429") ? "rate_limited" : "other" }
      : routeReply(request.request, request.candidates ?? []);
  return send({
    id: request.id,
    ok: true,
    backend: "fake",
    model: String(process.pid),
    latency_ms: 1,
    reply,
  });
});
