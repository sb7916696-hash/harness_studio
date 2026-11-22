/**
 * The levels in ranking, and the capability-ranking engine with its explanation (router/ranking.ts):
 * an in-process app, direct models given by a fake source, nothing real is run.
 */
import { describe, expect, it } from "vitest";
import { LEVEL_FIT, levelResolver } from "../src/router/levels.js";
import type { DirectModel } from "../src/router/models.js";
import { rankWithExplanation } from "../src/router/ranking.js";
import { makeTestApp, type TestApp } from "./helpers.js";

const dm = (providerId: string, modelId: string, extra: Partial<DirectModel> = {}): DirectModel => ({ providerId, modelId, label: modelId, free: true, local: false, tools: true, contextWindow: 128_000, ...extra });
// tierOf: "-lite" is fast, a plain name balanced, "-pro" strong.
const MODELS = [dm("p1", "alpha-lite"), dm("p2", "beta-plain"), dm("p3", "gamma-pro")];

function setup(models: DirectModel[] = MODELS, allowPaid = false): TestApp {
  const t = makeTestApp();
  t.ctx.modelRouter.setSource({ direct: async () => models, allowPaid: () => allowPaid });
  return t;
}
const keys = (r: Array<{ key: string }>) => r.map((c) => c.key);

describe("levels decide the ranking", () => {
  it("easy puts the LOW model first, medium the MEDIUM one, hard the HIGH one", async () => {
    const t = setup();
    expect(keys(await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "easy"))[0]).toBe("p1/alpha-lite");
    expect(keys(await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "medium"))[0]).toBe("p2/beta-plain");
    expect(keys(await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "hard"))[0]).toBe("p3/gamma-pro");
    await t.app.close();
  });

  it("a MAX/EXTRA level goes first on hard work and last on easy work", async () => {
    const t = setup();
    t.ctx.routerSettings.setLevelOverride("p2/beta-plain", "extra");
    const hard = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "hard");
    expect(keys(hard)[0]).toBe("p2/beta-plain");
    expect(hard[0]!.explain).toMatchObject({ level: "extra", levelBasis: "override", fit: LEVEL_FIT.hard.extra });
    const easy = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "easy");
    expect(keys(easy).at(-1)).toBe("p2/beta-plain");
    await t.app.close();
  });

  it("unknown evidence is an estimate capped at HIGH, never a verified MAX or EXTRA", async () => {
    const t = setup();
    for (const c of await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "hard")) {
      expect(c.explain.levelBasis).toBe("estimate");
      expect(["low", "medium", "high"]).toContain(c.explain.level);
      expect(c.explain.reasons.join(" ")).toMatch(/estimate .*not verified/);
    }
    await t.app.close();
  });
});

describe("the explanation", () => {
  it("names the level basis with its benchmark sources, the fit, cost and reasons", async () => {
    const t = setup([dm("p1", "alpha-lite"), dm("p2", "beta-plain", { free: false }), dm("p4", "delta-local", { local: true })], true);
    levelResolver.configure({ score: (id) => (id === "beta-plain" ? 90 : null), sources: () => ["aider", "swe-bench"] });
    const r = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "hard");
    const beta = r.find((c) => c.key === "p2/beta-plain")!;
    expect(beta.explain).toMatchObject({ level: "extra", levelBasis: "benchmark", levelScore: 90, levelSources: ["aider", "swe-bench"], fit: LEVEL_FIT.hard.extra, cost: "paid", rest: null, reliability: null, windowMin: null });
    expect(beta.explain.reasons.join("\n")).toMatch(/benchmark score 90 \(aider, swe-bench\)/);
    expect(r.find((c) => c.key === "p1/alpha-lite")!.explain.cost).toBe("free");
    expect(r.find((c) => c.key === "p4/delta-local")!.explain.cost).toBe("local");
    expect(r.map((c) => c.rank)).toEqual([1, 2, 3]);
    await t.app.close();
  });

  it("lists a resting model last, with when it is back and why; not among the live ones", async () => {
    const t = setup();
    t.ctx.router.rest("p3/gamma-pro", 10 * 60_000, "RATE_LIMITED: too many requests");
    const live = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "hard", { includeResting: false });
    expect(keys(live)).not.toContain("p3/gamma-pro");
    const all = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "hard", { includeResting: true });
    const last = all.at(-1)!;
    expect(last.key).toBe("p3/gamma-pro");
    expect(last.explain.rest).toMatchObject({ reason: "RATE_LIMITED: too many requests" });
    expect(all.slice(0, -1).every((c) => c.explain.rest === null)).toBe(true);
    await t.app.close();
  });

  it("reliability only orders models the policy scored equal, and never overrides a higher score", async () => {
    const t = setup([dm("p1", "same-plain"), dm("p2", "same-plain"), dm("p3", "other-lite")]);
    // p2 is more reliable than p1; p3 is the most reliable of all but scores lower on medium work.
    t.ctx.router.setReliability((app) => (app === "p3" ? 0.99 : app === "p2" ? 0.9 : 0.2));
    const r = await rankWithExplanation(t.ctx.modelRouter, t.ctx.router, "medium");
    expect(keys(r)).toEqual(["p2/same-plain", "p1/same-plain", "p3/other-lite"]);
    expect(r[0]!.score).toBe(r[1]!.score);
    expect(r[0]!.explain.reliability).toBe(0.9);
    expect(r[2]!.explain.reliability).toBe(0.99);
    await t.app.close();
  });
});

describe("GET /api/router/ranking and the cli previews", () => {
  it("returns the ranked candidates with explain, and rejects a missing or unknown level", async () => {
    const t = setup();
    const res = await t.app.inject({ method: "GET", url: "/api/router/ranking?level=easy" });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ level: string; candidates: Array<{ key: string; rank: number; level: string; explain: { reasons: string[] } }> }>();
    expect(body.level).toBe("easy");
    expect(body.candidates[0]).toMatchObject({ key: "p1/alpha-lite", rank: 1, level: "low", explain: { level: "low", levelBasis: "estimate", fit: 30, cost: "free", rest: null, reliability: null, windowMin: null } });
    expect(body.candidates[0]!.explain.reasons.length).toBeGreaterThan(2);
    expect((await t.app.inject({ method: "GET", url: "/api/router/ranking?level=nope" })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "GET", url: "/api/router/ranking" })).statusCode).toBe(400);
    await t.app.close();
  });

  it("resting=0 hides resting models", async () => {
    const t = setup();
    t.ctx.router.rest("p1/alpha-lite", 60_000, "busy");
    const shown = (await t.app.inject({ method: "GET", url: "/api/router/ranking?level=easy" })).json<{ candidates: Array<{ key: string }> }>();
    const hidden = (await t.app.inject({ method: "GET", url: "/api/router/ranking?level=easy&resting=0" })).json<{ candidates: Array<{ key: string }> }>();
    expect(keys(shown.candidates)).toContain("p1/alpha-lite");
    expect(keys(hidden.candidates)).not.toContain("p1/alpha-lite");
    await t.app.close();
  });

  it("/api/router/cli previews carry the same explain fields", async () => {
    const t = setup();
    const view = (await t.app.inject({ method: "GET", url: "/api/router/cli" })).json<{ preview: Record<string, Array<{ key: string; level: string; explain?: { reasons: string[] } }>> }>();
    const hard = view.preview.hard!;
    expect(hard[0]).toMatchObject({ key: "p3/gamma-pro", level: "high", explain: { level: "high", levelBasis: "estimate", fit: LEVEL_FIT.hard.high, cost: "free" } });
    expect(hard[0]!.explain!.reasons.length).toBeGreaterThan(2);
    await t.app.close();
  });
});
