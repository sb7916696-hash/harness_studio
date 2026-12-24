/**
 * The ONE place that turns an app id into an AppControl (control.ts): a CLI agent gets the generic CliControl (flags read from its own
 * help), any other app comes from the desktop transport (UI Automation driver), and an app no transport can drive has none.
 * Nothing here names an app. The hub also keeps one snapshot per app (capabilities and the models it lists) so the ranking view can
 * show mode, model and effort instantly, without asking the app again.
 *
 * Wiring (context.ts): `const hub = createControlHub({ router, connections, settings }); modelRouter.setControls(hub); configureControls(hub);`
 * (`help` and `profile` default to running the agent's own help command and to nothing).
 */
import type { PoolModel } from "../model-pool.js";
import { textOf } from "../model-pool.js";
import { agentFile, CLI_AGENTS } from "../agents.js";
import type { AppCapabilities, AppControl, AppModel } from "./control.js";
import { CliControl, type CliModelInfo } from "./cli-control.js";
import { wayMayAct } from "./connect.js";
import type { Way } from "./cli-text.js";
import { desktopControlFor, desktopWaysFor } from "./desktop/index.js";
import { chooseWay, wayFromTransport, type ProductConnection, type WayState } from "./connection-ease.js";
import { APP_REGISTRY } from "../desktop-scan.js";

/** What the hub needs from the rest of the server (all injectable so tests run nothing). */
export interface ControlDeps {
  /** The models the pool lists for a CLI agent. */
  poolModels: (agentId: string) => PoolModel[];
  /** The way Harness-Studio proved for the agent, or null. */
  way: (agentId: string) => (Pick<Way, "inline" | "structured"> & Partial<Way> & { actsItself?: boolean }) | null;
  /** "Require harness-owned writes" allows the agent to edit files itself. */
  mayActDirectly: (agentId: string) => boolean;
  /** The agent's own help text; absent: the agent's help command is run (output kept for ten minutes). */
  help?: (agentId: string) => Promise<string>;
  /** Effort levels the agent documents outside its help (its model cache or config), or null; absent: none. */
  profile?: (agentId: string) => Promise<string[] | null>;
  /** A desktop app's control; absent: the real desktop module is asked. */
  desktop?: (appId: string) => Promise<AppControl | null>;
  /** The desktop apps of one product (registry entries linked to the CLI id), with what is known of each; absent: none. */
  desktopWays?: (cliId: string) => Array<{ id: string; present: boolean; connected: boolean | null; way: "electron-cdp" | "uia"; note?: string }>;
}

/** What the hub last read of one app. */
export interface ControlSnapshot {
  appId: string;
  at: number;
  capabilities: AppCapabilities;
  /** The models the app lists; null when it has no model choice. */
  models: AppModel[] | null;
}

const HELP_TTL_MS = 10 * 60_000;

export class ControlHub {
  private readonly controls = new Map<string, AppControl>();
  private readonly snapshots = new Map<string, ControlSnapshot>();
  private readonly pending = new Map<string, Promise<ControlSnapshot | null>>();
  private readonly helps = new Map<string, { at: number; text: Promise<string> }>();

  constructor(private readonly deps: ControlDeps) {}

  /** The help text of an agent, read once and kept for a while (it is an external program run). */
  private help(agentId: string): Promise<string> {
    const kept = this.helps.get(agentId);
    if (kept !== undefined && Date.now() - kept.at < HELP_TTL_MS) return kept.text;
    const text = (this.deps.help ?? defaultHelp)(agentId).catch(() => "");
    this.helps.set(agentId, { at: Date.now(), text });
    return text;
  }

  /** The control of an app, or null when no transport can drive it. */
  async controlFor(appId: string): Promise<AppControl | null> {
    const def = CLI_AGENTS.find((d) => d.id === appId);
    if (def !== undefined) {
      const kept = this.controls.get(appId);
      if (kept !== undefined) return kept;
      const control = new CliControl({
        def,
        help: () => this.help(appId),
        models: async () => this.deps.poolModels(appId).map(toCliModel),
        profileEfforts: async () => (await this.deps.profile?.(appId)) ?? [],
        way: () => {
          const w = this.deps.way(appId);
          return w === null ? null : { acts: wayMayAct(w as Way & { actsItself?: boolean }), inline: w.inline, structured: w.structured };
        },
        mayActDirectly: () => this.deps.mayActDirectly(appId),
      });
      this.controls.set(appId, control);
      return control;
    }
    try {
      return this.deps.desktop !== undefined ? await this.deps.desktop(appId) : desktopControlFor(appId);
    } catch {
      return null;
    }
  }

  /**
   * THE EASE RANKING (connection-ease.ts) for a product that has a CLI agent and desktop apps: every way with what is known of it, and
   * the easiest working one with the reason. Nothing is run; the states come from the connections and the desktop manager.
   */
  productConnection(cliId: string): ProductConnection {
    const def = CLI_AGENTS.find((d) => d.id === cliId);
    const w = this.deps.way(cliId);
    const ways: WayState[] = [];
    if (def !== undefined) {
      const cw = w === null ? null : wayFromTransport(w.transport ?? (w.structured ? "CLI-HEADLESS" : null));
      ways.push({ way: cw ?? "cli-headless", present: w !== null, connected: w !== null ? true : null, via: cliId, ...(w === null ? { note: "not connected yet" } : {}) });
    }
    for (const d of this.deps.desktopWays?.(cliId) ?? []) ways.push({ way: d.way, present: d.present, connected: d.connected, via: d.id, ...(d.note !== undefined ? { note: d.note } : {}) });
    const members = [cliId, ...APP_REGISTRY.filter((a) => a.cli === cliId && a.desktop !== undefined).map((a) => a.id)];
    return { productId: cliId, name: def?.name ?? cliId, members, ways, choice: chooseWay(ways) };
  }

  /** The control of the product's easiest working way (a CLI id or a desktop id); null when no way works. */
  async easiestControl(cliId: string): Promise<{ control: AppControl; via: string; reason: string } | null> {
    const pc = this.productConnection(cliId);
    if (pc.choice.chosen === null || pc.choice.via === null) return null;
    const control = await this.controlFor(pc.choice.via);
    return control === null ? null : { control, via: pc.choice.via, reason: pc.choice.reason };
  }

  /** The last snapshot of an app, instantly; null when none was read yet. */
  peek(appId: string): ControlSnapshot | null {
    return this.snapshots.get(appId) ?? null;
  }

  /** Reads the app (once at a time) and keeps the snapshot. Null when the app has no control or could not be read. */
  ensure(appId: string): Promise<ControlSnapshot | null> {
    const kept = this.snapshots.get(appId);
    if (kept !== undefined) return Promise.resolve(kept);
    const running = this.pending.get(appId);
    if (running !== undefined) return running;
    const p = (async (): Promise<ControlSnapshot | null> => {
      try {
        const control = await this.controlFor(appId);
        if (control === null) return null;
        const [capabilities, models] = await Promise.all([control.capabilities(), control.listModels()]);
        const snap: ControlSnapshot = { appId, at: Date.now(), capabilities, models };
        this.snapshots.set(appId, snap);
        return snap;
      } catch {
        return null;
      } finally {
        this.pending.delete(appId);
      }
    })();
    this.pending.set(appId, p);
    return p;
  }

  /** Forgets what was read of an app (its models, plan or sign-in changed). */
  invalidate(appId: string): void {
    this.snapshots.delete(appId);
    this.helps.delete(appId);
    this.controls.delete(appId);
  }
}

/** Runs the agent's own help command (the one connect.ts reads) and returns what it printed. */
async function defaultHelp(agentId: string): Promise<string> {
  const def = CLI_AGENTS.find((d) => d.id === agentId);
  const file = def === undefined ? null : await agentFile(def);
  return def === undefined || file === null ? "" : textOf(file, def.helpArgs, 30_000).catch(() => "");
}

const toCliModel = (m: PoolModel): CliModelInfo => ({
  id: m.modelId,
  label: m.label,
  usable: !m.gone && m.state !== "failed" && m.state !== "excluded",
  ...(m.reason !== "" && (m.gone || m.state === "failed" || m.state === "excluded") ? { lockedReason: m.reason } : {}),
});

let hub: ControlHub | null = null;

/** Sets the hub the whole server uses (null: nothing is driven, as in tests that never wire one). */
export function configureControls(next: ControlHub | null): void {
  hub = next;
}

export function controlHub(): ControlHub | null {
  return hub;
}

/** The control of an app through the configured hub; null when no hub is configured or no transport can drive the app. */
export async function controlFor(appId: string): Promise<AppControl | null> {
  return hub === null ? null : hub.controlFor(appId);
}

/** The usual hub: the pool's models, the connected ways, the user's settings, the agent's own `--help`, the real desktop module. */
export function createControlHub(w: {
  router: { poolModels: (agentId: string) => PoolModel[] };
  connections: { wayFor: ControlDeps["way"] };
  settings: { mayActDirectly: (agentId: string) => boolean };
  help?: ControlDeps["help"];
  profile?: ControlDeps["profile"];
}): ControlHub {
  return new ControlHub({
    poolModels: (id) => w.router.poolModels(id),
    way: (id) => w.connections.wayFor(id),
    mayActDirectly: (id) => w.settings.mayActDirectly(id),
    desktopWays: desktopWaysFor,
    ...(w.help !== undefined ? { help: w.help } : {}),
    ...(w.profile !== undefined ? { profile: w.profile } : {}),
  });
}
