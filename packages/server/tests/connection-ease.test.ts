/** The ease ranking (router/connection-ease.ts) and its use in the inventory candidates (one row per product). Unit class, nothing is run. */
import { describe, expect, it } from "vitest";
import { chooseWay, EASE_ORDER } from "../src/router/connection-ease.js";
import { buildCandidates } from "../src/inventory/candidates.js";

describe("chooseWay", () => {
  it("documented order: API/ACP > headless CLI > PTY > DevTools > UI Automation", () => {
    expect(EASE_ORDER).toEqual(["official-api", "acp", "cli-headless", "cli-pty", "electron-cdp", "uia"]);
  });
  it("picks the highest-ranked connected way and says what it skipped", () => {
    const c = chooseWay([{ way: "uia", present: true, connected: true, via: "app" }, { way: "electron-cdp", present: true, connected: true, via: "app" }, { way: "cli-headless", present: true, connected: true, via: "cli" }]);
    expect(c.chosen).toBe("cli-headless");
    expect(c.proved).toBe(true);
  });
  it("falls down the list when the easier way failed, and uses an untested present way only when none is proved", () => {
    expect(chooseWay([{ way: "cli-headless", present: true, connected: false, note: "login" }, { way: "electron-cdp", present: true, connected: true }]).chosen).toBe("electron-cdp");
    const c = chooseWay([{ way: "cli-headless", present: false, connected: null }, { way: "uia", present: true, connected: null }]);
    expect(c).toMatchObject({ chosen: "uia", proved: false });
    expect(chooseWay([{ way: "cli-headless", present: true, connected: false }]).chosen).toBeNull();
  });
});

const report = { apps: [], runtimes: [], models: [], openclaw: null } as never;
const deps = (cliRoutable: boolean, deskWay: "electron-cdp" | "uia") => ({
  installed: async () => [{ id: "codex", name: "Codex CLI", ready: true, acp: false }] as never,
  resting: () => [],
  windowState: () => undefined,
  poolAgents: () => [{ agentId: "codex", name: "Codex CLI" }],
  poolModels: () => (cliRoutable ? [{ modelId: "gpt-5", tier: "strong" as const }] : []),
  desktop: () => [{ id: "codex-desktop", name: "Codex desktop", way: deskWay }],
  cliOfDesktop: (id: string) => (id === "codex-desktop" ? "codex" : null),
});

describe("one row per product in the candidates", () => {
  it("CLI and desktop both work: one row, the CLI way, with the reason", async () => {
    const cs = await buildCandidates(report, deps(true, "electron-cdp"));
    const rows = cs.filter((c) => c.app === "codex" || c.app === "codex-desktop");
    expect(rows.map((r) => r.app)).toEqual(["codex"]);
    expect(rows[0]!.wayReason).toMatch(/easier ways skipped|uses/);
  });
  it("CLI not usable: the desktop row stays, with its way and the failure noted", async () => {
    const cs = await buildCandidates(report, deps(false, "electron-cdp"));
    const rows = cs.filter((c) => c.app === "codex" || c.app === "codex-desktop");
    expect(rows.map((r) => r.app)).toEqual(["codex-desktop"]);
    expect(rows[0]).toMatchObject({ way: "electron-cdp", routable: true });
  });
});
