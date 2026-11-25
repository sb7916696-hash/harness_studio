/**
 * Same-agent repair round (router/repair.ts) and the approval gate (router/approval-gate.ts).
 * Result class of every test here: "mock" = stand-in streams/runners that prove the wiring and the policy; nothing is evidence about a real app.
 */
import type { HarnessModelRequest, ProviderEvent } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { gateApproval } from "../src/router/approval-gate.js";
import { cliTextStream } from "../src/router/cli-text.js";
import { guardIntentOnly } from "../src/router/intent-guard.js";
import { hashText, PROMPT_TEMPLATE_VERSION } from "../src/router/prompt-builder.js";
import { buildRepairPrompt, repairKindOf, withRepair, type RepairRound } from "../src/router/repair.js";
import type { Runner } from "../src/router/transports.js";

const CALL = '<tool_call>{"name": "Write", "arguments": {"file_path": "a.txt", "content": "ok"}}</tool_call>';
const req = (): HarnessModelRequest => ({ model: "x", system: "", tools: [{ name: "Write", description: "Write", parameters: { type: "object", properties: {} } as never }], messages: [{ id: "1", role: "user", blocks: [{ kind: "text", text: "create a.txt" }] }] });
async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const lastUser = (r: HarnessModelRequest): string => {
  const m = [...r.messages].reverse().find((x) => x.role === "user")!;
  return m.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("");
};
/** A scripted agent: reply n of the script for call n. */
const scripted = (replies: string[], seen: HarnessModelRequest[]) => (rq: HarnessModelRequest, said: { text: string }) => {
  seen.push(rq);
  const text = replies[Math.min(seen.length - 1, replies.length - 1)]!;
  return guardIntentOnly(
    (async function* (): AsyncGenerator<ProviderEvent> {
      if (text.includes("<tool_call>")) yield { type: "tool-call", id: "c", name: "Write", argsDelta: "{}" };
      else yield { type: "text-delta", text };
      yield { type: "finish", reason: text.includes("<tool_call>") ? "tool_use" : "stop" };
    })(),
    rq,
    said,
  );
};

describe("repair round (mock streams)", () => {
  it("intent-only then a real tool call: the SAME agent is asked again, once, and the step succeeds with no error", async () => {
    const seen: HarnessModelRequest[] = [];
    const rounds: RepairRound[] = [];
    const ev = await collect(withRepair(scripted(["I'll create a.txt now.", CALL], seen), req(), { hooks: { onRound: (r) => rounds.push(r) } }));
    expect(seen).toHaveLength(2);
    expect(ev.some((e) => e.type === "error")).toBe(false);
    expect(ev.some((e) => e.type === "tool-call")).toBe(true);
    expect(rounds).toHaveLength(1);
    // The second request carries what the agent said and the corrective prompt, which names exactly what was missing.
    const repairText = lastUser(seen[1]!);
    expect(repairText).toMatch(/No tool call was made and no file was edited/);
    expect(repairText).toMatch(/Repair round 1 of 2/);
    expect(JSON.stringify(seen[1]!.messages)).toContain("I'll create a.txt now.");
    // Audit record: template version + sha256 of the exact corrective text.
    const built = buildRepairPrompt({ kind: "intent-only", round: 1, max: 2, said: "x", why: rounds[0]!.missing });
    expect(rounds[0]!.promptVersion).toBe(PROMPT_TEMPLATE_VERSION);
    expect(rounds[0]!.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashText(built.text)).toHaveLength(64);
  });

  it("the budget is spent (2 rounds), then the original failure goes to the router's fallback", async () => {
    const seen: HarnessModelRequest[] = [];
    const rounds: RepairRound[] = [];
    const ev = await collect(withRepair(scripted(["I'll do it later."], seen), req(), { hooks: { onRound: (r) => rounds.push(r) } }));
    expect(seen).toHaveLength(3); // first try + 2 repair rounds
    expect(rounds.map((r) => r.round)).toEqual([1, 2]);
    const err = ev.filter((e) => e.type === "error");
    expect(err).toHaveLength(1);
    expect(repairKindOf((err[0] as { error: { detail: string } }).error.detail)).toBe("intent-only");
  });

  it("quota policy: a denied round is not made, the failure falls back at once", async () => {
    const seen: HarnessModelRequest[] = [];
    const ev = await collect(withRepair(scripted(["I'll do it later."], seen), req(), { hooks: { allow: () => "its known quota cannot hold another request" } }));
    expect(seen).toHaveLength(1);
    expect(ev.filter((e) => e.type === "error")).toHaveLength(1);
    expect(ev.some((e) => e.type === "thinking-delta" && /No repair round/.test(e.text))).toBe(true);
  });

  it("an error that is not repairable (rate limit, auth, refusal) is passed on unchanged with no repair", async () => {
    let calls = 0;
    const ev = await collect(withRepair(() => { calls++; return (async function* (): AsyncGenerator<ProviderEvent> { yield { type: "error", error: { kind: "rate_limit", detail: "429 too many requests" } as never }; })(); }, req()));
    expect(calls).toBe(1);
    expect(ev).toHaveLength(1);
  });

  it("max 0 switches repair off", async () => {
    const seen: HarnessModelRequest[] = [];
    await collect(withRepair(scripted(["I'll do it later."], seen), req(), { max: 0 }));
    expect(seen).toHaveLength(1);
  });

  it("an empty answer is repaired too", async () => {
    let n = 0;
    const run = () => (async function* (): AsyncGenerator<ProviderEvent> {
      n++;
      if (n === 1) yield { type: "error", error: { kind: "network", detail: "empty answer. " } as never };
      else {
        yield { type: "text-delta", text: "Done, created a.txt." };
        yield { type: "finish", reason: "stop" };
      }
    })();
    const ev = await collect(withRepair(run, req()));
    expect(n).toBe(2);
    expect(ev.some((e) => e.type === "error")).toBe(false);
  });
});

describe("approval gate (mock; wayMayAct + consent)", () => {
  const way = { args: [], inline: true, structured: false, transport: "CLI-HEADLESS" as const };
  const actingWay = { ...way, actsItself: true };
  const low = { flag: "--yes", risk: "low" as const, note: "" };
  const high = { flag: "--dangerously-skip-permissions", risk: "high" as const, note: "" };

  it("high-risk flags stay blocked without consent, even for an acting way the user allowed", () => {
    const g = gateApproval({ way: actingWay, mayActDirectly: true, consentHighRisk: false, options: [high] });
    expect(g.allowed).toBe(false);
    expect(g.args).toEqual([]);
    expect(g.reason).toMatch(/not consented/);
  });
  it("with consent the high-risk flag is allowed; a lower-risk option is preferred when one exists", () => {
    expect(gateApproval({ way: actingWay, mayActDirectly: true, consentHighRisk: true, options: [high] }).args).toEqual([high.flag]);
    expect(gateApproval({ way: actingWay, mayActDirectly: true, consentHighRisk: false, options: [high, low] }).args).toEqual(["--yes"]);
  });
  it("a read-only way (wayMayAct false) never gets an approval flag, whatever the consent", () => {
    const g = gateApproval({ way, mayActDirectly: true, consentHighRisk: true, options: [low] });
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/read-only/);
  });
  it("without the user's direct file access no flag is applied", () => {
    expect(gateApproval({ way: actingWay, mayActDirectly: false, consentHighRisk: true, options: [low] }).allowed).toBe(false);
  });

  it("wired in cliTextStream: a reply asking for approval re-runs with the flag only when the gate allows", async () => {
    const calls: string[][] = [];
    const run: Runner = async function* (r) {
      calls.push(((r as unknown as { extraArgs?: string[] }).extraArgs ?? []).slice());
      yield { type: "text", text: calls.length === 1 ? "Approval required to write a.txt" : CALL };
      yield { type: "exit", code: 0, stderr: "" };
    };
    const blockedLaunch = { approvalGate: () => gateApproval({ way: actingWay, mayActDirectly: true, consentHighRisk: false, options: [high] }) };
    await collect(cliTextStream("someagent", null, req(), process.cwd(), new AbortController().signal, run, way, blockedLaunch));
    expect(calls).toEqual([[]]); // no second call, no flag
    calls.length = 0;
    const okLaunch = { approvalGate: () => gateApproval({ way: actingWay, mayActDirectly: true, consentHighRisk: false, options: [low] }) };
    const ev = await collect(cliTextStream("someagent", null, req(), process.cwd(), new AbortController().signal, run, way, okLaunch));
    expect(calls).toEqual([[], ["--yes"]]);
    expect(ev.some((e) => e.type === "tool-call")).toBe(true);
  });
});
