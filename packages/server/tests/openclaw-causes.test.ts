/** Distinct failure causes of a brain decision (low_confidence, timeout, unreachable, invalid_reply, unsupported, circuit_open). Unit/mock: fake Gateway, no model. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { causeOfError, causeOfHostReason, readPluginCause, requestKey, FAILURE_CAUSES } from "../src/openclaw/causes.js";
import { DecisionWireError, parseRouteFacts } from "../src/openclaw/decision-wire.js";
import { OpenClawError } from "../src/openclaw/client.js";
import { OpenClawService, type SecretVault } from "../src/openclaw/service.js";
import { startFakeGateway, type FakeGateway } from "./openclaw-fake-gateway.js";

let gw: FakeGateway | null = null;
afterEach(async () => {
  await gw?.close();
  gw = null;
});

const unavailable = (reason: string, cause?: string) => ({ details: { status: "unavailable", reason, ...(cause !== undefined ? { cause } : {}) } });

describe("cause mapping", () => {
  it("maps every host provider reason to one of the six causes", () => {
    expect(causeOfHostReason("circuit-open")).toBe("circuit_open");
    expect(causeOfHostReason("deadline")).toBe("timeout");
    expect(causeOfHostReason("unsupported-input")).toBe("unsupported");
    expect(causeOfHostReason("invalid-response")).toBe("invalid_reply");
    expect(causeOfHostReason("transport")).toBe("unreachable");
    expect(causeOfHostReason(undefined)).toBe("unreachable");
  });

  it("prefers the cause the outcome carries, then the plugin record, then the host reason", () => {
    let err: unknown;
    try { parseRouteFacts(unavailable("transport", "low_confidence"), []); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(DecisionWireError);
    expect(causeOfError(err)).toBe("low_confidence");
    expect(causeOfError(new DecisionWireError("unavailable", "x", "transport"), { cause: "timeout" })).toBe("timeout");
    expect(causeOfError(new DecisionWireError("unavailable", "x", "transport"))).toBe("unreachable");
    expect(causeOfError(new DecisionWireError("bad_answer", "x"))).toBe("invalid_reply");
    expect(causeOfError(new OpenClawError("timeout", "t"))).toBe("timeout");
    expect(causeOfError(new OpenClawError("network", "n"))).toBe("unreachable");
    expect(causeOfError(new OpenClawError("auth", "a"))).toBeNull();
    expect(FAILURE_CAUSES).toHaveLength(7); // six plus warming_up (F5)
  });

  it("an unknown cause string is ignored (host reason decides)", () => {
    let err: unknown;
    try { parseRouteFacts(unavailable("invalid-response", "made_up"), []); } catch (e) { err = e; }
    expect(causeOfError(err)).toBe("invalid_reply");
  });
});

describe("plugin diagnostics file", () => {
  it("returns the newest record for this request only, never matching by text", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vci-diag-"));
    const file = path.join(dir, "f.jsonl");
    const key = requestKey("fix the bug");
    writeFileSync(file, [
      JSON.stringify({ at: 1000, key, cause: "timeout" }),
      JSON.stringify({ at: 2000, key: requestKey("other"), cause: "unsupported" }),
      JSON.stringify({ at: 3000, key, cause: "low_confidence", workerCode: "low_confidence" }),
      "{torn",
    ].join("\n"));
    expect(readPluginCause(file, "fix the bug", 0)).toEqual({ cause: "low_confidence", workerCode: "low_confidence" });
    expect(readPluginCause(file, "fix the bug", 3001)).toBeNull();
    expect(readPluginCause(file, "unknown request", 0)).toBeNull();
    expect(readPluginCause(path.join(dir, "missing"), "fix the bug", 0)).toBeNull();
    expect(readPluginCause(undefined, "fix the bug", 0)).toBeNull();
  });
});

describe("OpenClawService reports the distinct cause", () => {
  const queue = [{ kind: "direct", key: "groq/x", label: "g", tier: "balanced", score: 1, why: "", model: { providerId: "groq", modelId: "x", label: "x", free: true, local: false, tools: true, contextWindow: 1 } }] as never;
  const rating = { level: "easy", confidence: 0.5, why: [] } as const;
  function svc(g: FakeGateway, extra: Record<string, unknown> = {}, patch: Record<string, unknown> = {}) {
    let doc: Record<string, unknown> = { openclaw: { enabled: true, useBrain: true, baseUrl: g.url, ...patch } };
    const vault: SecretVault = { read: async () => g.token, write: async () => 0, delete: async () => false };
    return new OpenClawService({ readUser: () => doc, writeUser: (d) => { doc = d; }, vault, warmUpOnStart: false, ...extra });
  }

  it("host deadline -> timeout, host overloaded -> unreachable, in the note, lastError and the counters", async () => {
    gw = await startFakeGateway({ shape: "details-unavailable" });
    const s1 = svc(gw);
    const a = await s1.advise({ prompt: "fix the bug", rating, queue });
    expect(a?.note).toMatch(/unavailable \(timeout,/);
    expect((await s1.status()).lastError).toMatchObject({ cause: "timeout" });
    await gw.close();
    gw = await startFakeGateway({ shape: "unavailable" });
    const s2 = svc(gw);
    expect((await s2.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/unavailable \(unreachable,/);
    expect((await s2.status()).failureCauses).toEqual({ unreachable: 1 });
  });

  it("the plugin's own record wins over the host reason (low_confidence travels as host transport)", async () => {
    gw = await startFakeGateway({ shape: "unavailable" });
    const file = path.join(mkdtempSync(path.join(tmpdir(), "vci-diag-")), "f.jsonl");
    writeFileSync(file, JSON.stringify({ at: Date.now() + 5, key: requestKey("fix the bug"), cause: "low_confidence", reason: "transport" }) + "\n");
    const s = svc(gw, { pluginDiagnosticsFile: file });
    const a = await s.advise({ prompt: "fix the bug", rating, queue });
    expect(a?.note).toMatch(/unavailable \(low_confidence,/);
    expect((await s.status()).lastError?.cause).toBe("low_confidence");
  });

  it("an unreachable Gateway is reported as unreachable", async () => {
    gw = await startFakeGateway();
    const s = svc(gw, {}, { baseUrl: "http://127.0.0.1:1" });
    expect((await s.advise({ prompt: "fix the bug", rating, queue }))?.note).toMatch(/unavailable \(unreachable,/);
  });
});
