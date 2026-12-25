/**
 * The first start on a computer: what Harness-Studio may do there is the user's choice, asked before any of it happens.
 *
 * The installed app (and `npm start`) sets HARNESS_ASK_FIRST=1. On a computer without a Harness-Studio of its own yet, nothing is
 * scanned, connected or controlled until the user has answered the first-start page; the answers are ordinary settings afterwards.
 * Someone who used it before this page existed keeps the settings they have and is not asked.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { parseBody } from "./errors.js";
import type { RouterSettings } from "./router/index.js";
import type { SettingsController } from "./settings.js";

export interface SetupChoices {
  /** Look for AI apps and coding agents installed on this computer, and read their model lists. */
  findApps: boolean;
  /** Send each one found a short test prompt (on the user's own account there) and use it. */
  connectApps: boolean;
  /** Type into the windows of AI desktop apps and read their answers. */
  desktopApps: boolean;
  /** Let agents that have no read-only mode change files themselves (between a snapshot and a diff); without it they are not used. */
  agentsEdit: boolean;
  /** Let the agent see the screen and use mouse and keyboard (it still asks before each kind of action). */
  screenControl: boolean;
}

export interface SetupView {
  /** The first-start page still has to be answered. */
  pending: boolean;
  choices: SetupChoices;
}

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Whether the user of these settings still has to be asked. */
export function setupPending(userSettings: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.HARNESS_ASK_FIRST !== "1") return false;
  if (record(userSettings.setup).done === true) return false;
  // Router settings without a mark of this page: they come from before it.
  return userSettings.setup !== undefined || userSettings.router === undefined;
}

export class FirstStart {
  private readonly listeners = new Set<(choices: SetupChoices) => void>();

  constructor(private readonly settings: SettingsController, private readonly router: RouterSettings, private readonly env: NodeJS.ProcessEnv = process.env) {
    // Marked at once: a router setting saved before the page is answered must not look like an older installation.
    if (this.pending && settings.read("user").setup === undefined) settings.replace("user", { ...settings.read("user"), setup: { done: false } });
  }

  get pending(): boolean {
    return setupPending(this.settings.read("user"), this.env);
  }

  view(): SetupView {
    const doc = this.settings.read("user");
    const pending = this.pending;
    return {
      pending,
      choices: {
        findApps: !pending && record(doc.setup).findApps !== false,
        connectApps: !pending && this.router.autoConnect,
        desktopApps: !pending && this.router.desktopConsent,
        agentsEdit: !pending && !this.router.harnessOwnedWrites,
        screenControl: doc.desktopControl === true,
      },
    };
  }

  answer(choices: SetupChoices): SetupView {
    const first = this.pending;
    this.router.setAutoConnect(choices.findApps && choices.connectApps);
    this.router.setDesktopConsent(choices.findApps && choices.desktopApps);
    this.router.setHarnessOwnedWrites(!(choices.findApps && choices.agentsEdit));
    // A new user starts with nothing on the never-use list; it is theirs to fill.
    if (first) this.router.setBlockedModels([]);
    // Nor is any app used before the user says yes to it (router/app-use.ts).
    if (first) this.router.setAppsAsk(true);
    this.settings.replace("user", { ...this.settings.read("user"), desktopControl: choices.screenControl, setup: { done: true, at: Date.now(), findApps: choices.findApps } });
    for (const tell of this.listeners) tell(this.view().choices);
    return this.view();
  }

  /** Called after every answer. */
  onAnswer(listener: (choices: SetupChoices) => void): void {
    this.listeners.add(listener);
  }
}

const ChoicesSchema = z.object({ findApps: z.boolean(), connectApps: z.boolean(), desktopApps: z.boolean(), /** Not sent by a page still open from before 0.1.6. */ agentsEdit: z.boolean().optional(), screenControl: z.boolean() }).strict();

export function registerSetupRoutes(app: FastifyInstance, firstStart: FirstStart): void {
  app.get("/api/setup", async (_request, reply) => reply.send(firstStart.view()));
  app.put("/api/setup", async (request, reply) => {
    const body = parseBody(ChoicesSchema, request.body);
    return reply.send(firstStart.answer({ ...body, agentsEdit: body.agentsEdit ?? firstStart.view().choices.agentsEdit }));
  });
}
