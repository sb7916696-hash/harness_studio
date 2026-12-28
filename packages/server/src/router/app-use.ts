/**
 * Which AI apps on this computer Harness-Studio may use: one switch per command line and per window, in one list. On: it may send
 * prompts there, on the user's own account. Off, or not answered yet: it never does, whoever asks (router, sub-agent, connection test).
 *
 * A new installation starts with every switch off. One from before this list keeps what it was using: the first scan writes that down
 * once (`keepWhatWasUsed`), and only apps it was not using wait for an answer.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { FoundCliAgent } from "../agents.js";
import type { ServerContext } from "../context.js";
import { parseBody } from "../errors.js";

export type AppKindOfUse = "cli" | "window";

export interface AppUseRow {
  kind: AppKindOfUse;
  id: string;
  name: string;
  /** Harness-Studio may use it. */
  on: boolean;
  /** The user has answered for it (or it was in use before there was a question). */
  decided: boolean;
  running: boolean;
  /** What using it means, or how it is doing. */
  note: string;
}

export interface AppUseView {
  /** The first look at this computer is over. */
  scanned: boolean;
  /** There are apps the user has not answered for. */
  ask: boolean;
  apps: AppUseRow[];
}

type Ctx = Omit<ServerContext, "app">;
export interface ScanSource { finished(): boolean; agents(): FoundCliAgent[] }

/** What a command line's connection says, in a few words. */
function cliNote(ctx: Ctx, agent: { id: string; problem?: string }, on: boolean): string {
  if (!on) return "Command line. Uses your own account and allowance there.";
  const c = ctx.connections.view().find((x) => x.agentId === agent.id);
  if (c === undefined) return agent.problem ?? "Not connected yet.";
  return c.state === "connected" ? "Connected." : c.state === "testing" ? "Connecting…" : c.note || agent.problem || "Not connected yet.";
}

export function appUseView(ctx: Ctx, scan: ScanSource): AppUseView {
  const s = ctx.routerSettings;
  const agents = scan.agents();
  const known = new Set(agents.map((a) => a.id));
  const clis = [...agents.map((a) => ({ id: a.id, name: a.name, ...(a.problem !== undefined ? { problem: a.problem } : {}) })), ...ctx.connections.userAdded().filter((a) => !known.has(a.id)).map((a) => ({ id: a.id, name: a.name }))];
  const apps: AppUseRow[] = [
    ...clis.map((a): AppUseRow => {
      const on = s.mayUse("cli", a.id);
      return { kind: "cli", id: a.id, name: a.name, on, decided: on || !s.appsAsk || s.useChoice("cli", a.id) !== undefined, running: false, note: cliNote(ctx, a, on) };
    }),
    ...ctx.desktop.view().filter((a) => a.installed === true).map((a): AppUseRow => {
      const on = s.mayUse("window", a.id);
      const about = ctx.desktop.app(a.id)?.desktop.askFirst;
      return { kind: "window", id: a.id, name: a.name, on, decided: on || !s.appsAsk || s.useChoice("window", a.id) !== undefined, running: a.running, note: on ? a.statusText : about ?? "Its window. Types your prompt there, out of sight, on your own account." };
    }),
  ].sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
  return { scanned: scan.finished(), ask: s.appsAsk && scan.finished() && apps.some((a) => !a.decided), apps };
}

/** The user's yes or no for one app (`byHand: false`: only left unanswered). A yes connects a command line at once; a no stops what is running there. */
export function setAppUse(ctx: Ctx, scan: ScanSource, kind: AppKindOfUse, id: string, on: boolean, byHand = true): void {
  const s = ctx.routerSettings;
  if (byHand) s.setByHand(kind, id, on);
  if (kind === "window") {
    if (on && !s.desktopConsent) {
      // The general switch was off: turning it on for this app must not bring back others the user had on before.
      for (const a of ctx.desktop.view()) if (s.everyApp || s.useChoice("window", a.id) === true) s.setDesktopAllowed(a.id, false);
      s.setDesktopConsent(true);
    }
    // A window is opened when a prompt needs it only while automatic connecting is on; every app has its own yes by now.
    if (on && s.appsAsk && !s.autoConnect) s.setAutoConnect(true);
    ctx.desktop.setAllowed(id, on);
    return;
  }
  s.setAgentUse(id, on);
  ctx.connections.setConsent(id, on);
  if (!on) return;
  const agent = scan.agents().find((a) => a.id === id);
  if (agent === undefined) return;
  const version = ctx.modelPool.view().agents.find((a) => a.agentId === id)?.version ?? "?";
  void ctx.connections.connect({ id, name: agent.name, ready: agent.ready, version }).catch((e: unknown) => ctx.log("warn", "connecting " + agent.name + " failed: " + (e as Error).message));
}

/** Once, on an installation from before this list: what was in use stays on, what the user had switched off stays off. */
export function keepWhatWasUsed(ctx: Ctx, scan: ScanSource): void {
  const s = ctx.routerSettings;
  if (s.appsAsk || ctx.firstStart.pending || !scan.finished()) return;
  for (const a of scan.agents()) {
    if (s.useChoice("cli", a.id) !== undefined) continue;
    const verdict = ctx.connections.promptVerdict(a.id);
    // One on the built-in never-use list, or never allowed, was not in use: it waits for an answer.
    if (verdict === null || verdict.allowed) s.setAgentUse(a.id, true);
    else if (verdict.basis === "denied") {
      s.setAgentUse(a.id, false);
      s.setByHand("cli", a.id, false);
    }
  }
  for (const a of ctx.desktop.view()) {
    if (a.installed !== true || s.useChoice("window", a.id) !== undefined) continue;
    if (s.mayUse("window", a.id)) s.setDesktopAllowed(a.id, true);
    else if (!s.desktopConsent) s.setDesktopAllowed(a.id, false);
  }
  s.setAppsAsk(true);
}

const PutBody = z.object({
  apps: z.array(z.object({ kind: z.enum(["cli", "window"]), id: z.string().min(1).max(200), on: z.boolean() })).max(300).default([]),
  /** The list was closed: apps left unanswered stay off, and are not asked about again. */
  done: z.boolean().optional(),
});

export function registerAppUseRoutes(app: FastifyInstance, ctx: Ctx, scan: ScanSource): void {
  app.get("/api/router/apps", async (_request, reply) => reply.send(appUseView(ctx, scan)));
  app.put("/api/router/apps", async (request, reply) => {
    const body = parseBody(PutBody, request.body);
    const rows = appUseView(ctx, scan).apps;
    // Only apps that are really here: an answer for anything else is dropped.
    for (const a of body.apps) if (rows.some((r) => r.kind === a.kind && r.id === a.id)) setAppUse(ctx, scan, a.kind, a.id, a.on);
    if (body.done === true) for (const r of appUseView(ctx, scan).apps) if (!r.decided) setAppUse(ctx, scan, r.kind, r.id, false, false);
    return reply.send(appUseView(ctx, scan));
  });
}
