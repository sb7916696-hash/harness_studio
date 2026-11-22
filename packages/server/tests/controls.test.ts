/** controlFor / ControlHub (router/controls.ts): CLI agents get the generic control, other apps come from the desktop driver, nothing runs a command in tests. */
import { describe, expect, it } from "vitest";
import { ControlHub, configureControls, controlFor, controlHub } from "../src/router/controls.js";
import type { AppControl } from "../src/router/control.js";

const base = { poolModels: () => [], way: () => null, mayActDirectly: () => false, help: async () => "  --model <m>  model\n", profile: async () => null };

describe("controlFor", () => {
  it("is a CLI control for a CLI agent id, the desktop control for any other app, and null when no transport can drive it", async () => {
    const fake: AppControl = { appId: "chatgpt", capabilities: async () => ({ files: false, terminal: false, web: true, images: true, structuredTools: false, maxInputChars: 8000, persistentChat: true, source: "probe" }), newSession: async (o) => ({ sessionId: "s", title: o.title, titledByApp: true, fresh: true }), listModels: async () => null, select: async () => ({ ok: true, selected: null, effort: null }) };
    const hub = new ControlHub({ ...base, desktop: async (id) => (id === "chatgpt" ? fake : null) });
    expect((await hub.controlFor("claude-code"))!.appId).toBe("claude-code");
    expect(await hub.controlFor("chatgpt")).toBe(fake);
    expect(await hub.controlFor("nothing")).toBeNull();
    expect(await controlFor("claude-code")).toBeNull(); // no hub configured: nothing is driven
    configureControls(hub);
    expect(controlHub()).toBe(hub);
    expect((await controlFor("claude-code"))!.appId).toBe("claude-code");
    configureControls(null);
  });

  it("builds and runs with the real desktop module present or absent: an unknown app is a null control, not an error", async () => {
    const hub = new ControlHub(base);
    await expect(hub.controlFor("no-such-desktop-app")).resolves.toBeNull();
  });

  it("keeps a snapshot for the ranking view, instantly, and forgets it on invalidate", async () => {
    const hub = new ControlHub({ ...base, poolModels: () => [{ key: "claude-code/m", agentId: "claude-code", modelId: "m", label: "M", access: "login", tier: "balanced", quotaGroup: "q", contextWindow: null, tools: true, reasoning: null, released: null, firstSeen: 0, lastSeen: 0, gone: false, state: "tested", reason: "" }] });
    expect(hub.peek("claude-code")).toBeNull();
    const snap = await hub.ensure("claude-code");
    expect(snap!.models!.map((m) => m.id)).toEqual(["m"]);
    expect(hub.peek("claude-code")).toBe(snap);
    hub.invalidate("claude-code");
    expect(hub.peek("claude-code")).toBeNull();
  });
});
