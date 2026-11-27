import type { ProviderEvent } from "@harness-studio/providers";
import { describe, expect, it } from "vitest";
import { classifyUnavailable } from "../src/router/availability.js";
import { STALL_PREFIX, withStallGuard } from "../src/router/stall-guard.js";

const text = (t: string): ProviderEvent => ({ type: "text-delta", text: t });
const all = async (events: AsyncIterable<ProviderEvent>) => {
  const out: ProviderEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
};

describe("stall guard", () => {
  it("passes a working stream through", async () => {
    const out = await all(withStallGuard(async function* () { yield text("a"); yield text("b"); }, new AbortController().signal, 200));
    expect(out).toEqual([text("a"), text("b")]);
  });

  it("stops a hung stream, aborts it and reports an error the router falls back on", async () => {
    let aborted = false;
    const started = Date.now();
    const out = await all(withStallGuard(async function* (signal) {
      signal.addEventListener("abort", () => (aborted = true));
      await new Promise(() => undefined);
      yield text("never");
    }, new AbortController().signal, 60));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(aborted).toBe(true);
    expect(out).toHaveLength(1);
    const error = out[0];
    expect(error?.type).toBe("error");
    if (error?.type !== "error") return;
    expect(error.error.detail).toContain(STALL_PREFIX);
    // Not read as a limit or a busy model: it is a failed attempt, so the next model takes the step at once.
    expect(classifyUnavailable(error.error)).toBeNull();
  });

  it("does not count the time the consumer takes between events", async () => {
    const out: ProviderEvent[] = [];
    for await (const e of withStallGuard(async function* () { yield text("a"); yield text("b"); }, new AbortController().signal, 60)) {
      out.push(e);
      await new Promise((r) => setTimeout(r, 120));
    }
    expect(out).toEqual([text("a"), text("b")]);
  });

  it("passes the user's Stop on", async () => {
    const user = new AbortController();
    setTimeout(() => user.abort(), 30);
    const out = await all(withStallGuard(async function* (signal) {
      await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
    }, user.signal, 5000));
    expect(out).toEqual([]);
  });
});
