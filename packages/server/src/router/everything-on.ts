/**
 * "Turn everything on": one step instead of a tour through the settings. It allows all that the first-start page asks about, every AI app
 * of the built-in list (command lines and windows, also ones installed later) and the OpenClaw Gateway. It is done when the router's key is
 * added, unless the user unticks it there, and by a button in Settings > Routing. What it means is written next to both.
 *
 * Left as they are: an app the user switched off by hand, an unknown program that only looks like an AI app (typing there could reach a
 * person), and "Restart apps to connect them" (closing an app can lose unsaved work).
 */
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import type { SetupChoices } from "../setup.js";

type Ctx = Pick<ServerContext, "routerSettings" | "firstStart" | "connections" | "openclaw" | "log">;

export const EVERYTHING: SetupChoices = { findApps: true, connectApps: true, desktopApps: true, agentsEdit: true, screenControl: true };

export function everythingIsOn(ctx: Ctx): boolean {
  const { choices, pending } = ctx.firstStart.view();
  const claw = ctx.openclaw.settings();
  return !pending && ctx.routerSettings.everyApp && Object.values(choices).every(Boolean) && claw.enabled && claw.useBrain;
}

export function turnEverythingOn(ctx: Ctx): void {
  const s = ctx.routerSettings;
  s.useEveryApp();
  // A list closed without an answer also refused the test prompts of its command lines.
  for (const id of ctx.connections.consentList().denied) if (!s.switchedOff("cli", id)) ctx.connections.setConsent(id, true);
  try {
    // Without a Gateway on this computer nothing changes: the router's key and rules decide, as before.
    ctx.openclaw.update({ enabled: true, useBrain: true });
  } catch (e) {
    ctx.log("warn", "OpenClaw could not be switched on: " + (e as Error).message);
  }
  // Last: whoever listens starts looking for the apps and connecting them.
  ctx.firstStart.answer(EVERYTHING);
}

export function registerEverythingOnRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get("/api/router/everything", async (_request, reply) => reply.send({ on: everythingIsOn(ctx) }));
  app.post("/api/router/everything", async (_request, reply) => {
    turnEverythingOn(ctx);
    return reply.send({ on: everythingIsOn(ctx) });
  });
}
