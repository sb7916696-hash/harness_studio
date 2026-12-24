/**
 * GET  /api/autopilot          status, last report, next run, what is new, what waits for the user
 * POST /api/autopilot/run      start a run now (returns at once; 202 started, 200 when one is already going)
 * PUT  /api/autopilot/consent  { desktop?: boolean, restart?: boolean } desktop control, and restarting apps to connect them
 * GET  /api/autopilot/catalog  applications, providers and models tracked separately (inventory/exposure.ts), with UNCONNECTABLE apps and why
 * POST /api/autopilot/desktop/:id/inspect  read-only look at one allowed desktop app's window (403 without the user's consent for that app)
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { parseBody } from "../errors.js";
import type { InventoryService } from "../inventory/index.js";
import { liveExposure } from "./catalog.js";
import { liveDeps } from "./live.js";
import { Autopilot } from "./service.js";
import { setAutopilotRerun } from "./trigger.js";
import type { AutopilotDeps } from "./types.js";

const instances = new WeakMap<object, Autopilot>();

/** The autopilot of this server (undefined before the routes were registered). start.ts schedules it. */
export function autopilotFor(ctx: object): Autopilot | undefined {
  return instances.get(ctx);
}

const ConsentSchema = z.object({ desktop: z.boolean().optional(), restart: z.boolean().optional() }).strict().refine((b) => b.desktop !== undefined || b.restart !== undefined, "desktop or restart is needed");

export function registerAutopilotRoutes(app: FastifyInstance, ctx: ServerContext, inventory: InventoryService, deps?: AutopilotDeps): Autopilot {
  const autopilot = new Autopilot(deps ?? liveDeps(ctx, inventory));
  instances.set(ctx, autopilot);
  setAutopilotRerun(() => { autopilot.requestRerun(); });
  app.addHook("onClose", async () => { autopilot.stop(); setAutopilotRerun(null); });
  const view = () => ({ ...autopilot.status(), desktopRestart: ctx.routerSettings.desktopRestart });
  app.get("/api/autopilot", async () => view());
  app.post("/api/autopilot/run", async (_req, reply) => {
    const r = autopilot.run("manual");
    return reply.code(r.started ? 202 : 200).send({ started: r.started, ...view() });
  });
  app.put("/api/autopilot/consent", async (req) => {
    const body = parseBody(ConsentSchema, req.body);
    if (body.desktop !== undefined) ctx.routerSettings.setDesktopConsent(body.desktop);
    if (body.restart !== undefined) ctx.routerSettings.setDesktopRestart(body.restart);
    return view();
  });
  app.get("/api/autopilot/catalog", async () => liveExposure(ctx, inventory));
  app.post("/api/autopilot/desktop/:id/inspect", async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1).max(80) }).parse(req.params);
    if (ctx.desktop.app(id) === undefined) return reply.code(404).send({ error: "Not a desktop app Harness-Studio knows: " + id });
    // The same consent as Connect: the per-app switch (or the one-time consent). Without it the window is not even listed.
    if (!ctx.desktop.allowed(id)) return reply.code(403).send({ error: "Desktop consent is off for " + id + ": Harness-Studio does not look at its window until you allow it (Settings, Routing, Apps)." });
    return reply.send({ inspection: await ctx.desktop.inspect(id) });
  });
  return autopilot;
}
