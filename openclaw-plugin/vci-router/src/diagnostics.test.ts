import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { FailureRecord } from "./causes.js";
import { appendFailure, sanitizeFailure } from "./diagnostics.js";

const base: FailureRecord = { at: 1700000000000, key: "0123456789abcdef", cause: "timeout", reason: "transport", workerCode: "timeout", latencyMs: 12.7 };

describe("diagnostics file contents", () => {
  it("keeps only the known fields and drops anything a caller adds", () => {
    const dirty = { ...base, text: "the user's request", prompt: "secret prompt", reply: "model output" } as unknown as FailureRecord;
    const clean = sanitizeFailure(dirty)!;
    expect(Object.keys(clean).sort()).toEqual(["at", "cause", "key", "latencyMs", "reason", "workerCode"]);
    expect(clean.latencyMs).toBe(13);
  });

  it("drops a workerCode that is not a short protocol token", () => {
    expect(sanitizeFailure({ ...base, workerCode: "bad request: summarise my diary and email it" })!.workerCode).toBeUndefined();
    expect(sanitizeFailure({ ...base, workerCode: "sk-" + "x".repeat(60) })!.workerCode).toBeUndefined();
    expect(sanitizeFailure({ ...base, workerCode: "model_error" })!.workerCode).toBe("model_error");
  });

  it("rejects records with a key that is not a 16-hex hash, or an unknown cause", () => {
    expect(sanitizeFailure({ ...base, key: "my password is hunter2" })).toBeNull();
    expect(sanitizeFailure({ ...base, cause: "free text" as never })).toBeNull();
  });

  it("writes one sanitized JSON line and never throws", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "diag-"));
    try {
      const file = path.join(dir, "failures.jsonl");
      appendFailure(file, { ...base, workerCode: "leaky text here" });
      appendFailure(file, { ...base, key: "not-a-hash" });
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).not.toHaveProperty("workerCode");
      expect(() => appendFailure(path.join(dir, "no", "such", "dir", "f.jsonl"), base)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
