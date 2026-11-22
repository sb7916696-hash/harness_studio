/**
 * From a prompt to an app that is ready to work: the purpose title, the ranking of every USABLE model of every app for the task, the best
 * one, a NEW session named after the purpose, the chosen model and effort applied and VERIFIED, and whether the app works natively or
 * through the bridge. It talks only to AppControl (control.ts), so a CLI agent, a desktop app and a chatbot are handled by the same code.
 *
 * Levels are derived at every call from the resolver (benchmarks first, then the name analysis, then overrides): nothing is cached here, so a
 * benchmark refresh or the autopilot's rediscovery is picked up by the next prompt with no restart.
 */
import { chooseEffort } from "./effort.js";
import { planBridge, taskNeedsOf, type BridgePlan, type BridgeSettings, type TaskNeeds } from "./bridge.js";
import type { AppControl, AppModel, AppSession, SelectResult } from "./control.js";
import { fitFor, levelResolver, versionRanks, type LevelResult, type LevelSignals } from "./levels.js";
import type { Difficulty } from "./rate.js";
import { tierOf } from "../model-pool.js";

export interface ControlCandidate {
  /** `<app>/<model>`; `<app>/default` when the app offers no model choice. */
  key: string;
  appId: string;
  /** The app's own id of the model; null: the app has no model choice (its current one is used). */
  modelId: string | null;
  label: string;
  level: LevelResult;
  fit: number;
  score: number;
  /** The efforts this model accepts, as the app lists them (empty: none). */
  efforts: string[];
  /** The effort that fits the task, or null. */
  effort: string | null;
}

export interface LeftOutModel {
  key: string;
  reason: string;
}

export interface ControlRanking {
  ranked: ControlCandidate[];
  leftOut: LeftOutModel[];
}

/** Every usable model of every control, best first for a task rated easy / medium / hard. Locked or unusable models are left out with the reason. */
export async function rankControlModels(
  controls: readonly AppControl[],
  task: Difficulty,
  opts: { resolve?: (s: LevelSignals) => LevelResult; skip?: (key: string) => string | null } = {},
): Promise<ControlRanking> {
  const resolve = opts.resolve ?? ((s: LevelSignals) => levelResolver.resolve(s));
  const ranked: ControlCandidate[] = [];
  const leftOut: LeftOutModel[] = [];
  for (const control of controls) {
    let models: AppModel[] | null = null;
    try {
      models = await control.listModels();
    } catch (e) {
      leftOut.push({ key: control.appId, reason: "its model list could not be read: " + (e as Error).message.slice(0, 120) });
      continue;
    }
    const entries: AppModel[] = models ?? [{ id: "default", label: control.appId, usable: true }];
    const orders = versionRanks(entries.map((m) => m.id));
    for (const m of entries) {
      const key = control.appId + "/" + m.id;
      if (!m.usable) {
        leftOut.push({ key, reason: "locked" + (m.lockedReason !== undefined && m.lockedReason !== "" ? ": " + m.lockedReason : "") });
        continue;
      }
      const rest = opts.skip?.(key) ?? null;
      if (rest !== null) {
        leftOut.push({ key, reason: rest });
        continue;
      }
      const level = resolve({ key, modelId: m.id, legacyTier: tierOf(m.id, m.label) });
      const fit = fitFor(task, level.level);
      const efforts = m.effortLevels ?? [];
      // Inside one family and tier, the newer version is placed higher (a small tie-break, never above a level step).
      ranked.push({ key, appId: control.appId, modelId: models === null ? null : m.id, label: m.label, level, fit, score: fit + 0.5 * (orders.get(m.id) ?? 0), efforts, effort: chooseEffort(task, efforts) });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return { ranked, leftOut };
}

export interface PreparedApp {
  title: string;
  appId: string;
  /** The model the app reports after the selection; null when it has no model choice or does not say. */
  model: string | null;
  effort: string | null;
  session: AppSession;
  select: SelectResult;
  plan: BridgePlan;
  /** The selection did not verify: the app's own current model is used. */
  fellBack: boolean;
  notes: string[];
}

const sameWord = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/**
 * Makes the chosen candidate ready: reads its capabilities, plans native or bridge, opens a NEW session named after the purpose, applies
 * the model and effort and checks what the app now reports. A failed check never leaves a silent wrong model: the app's current model is
 * used and the note says so.
 */
export async function prepareApp(opts: { control: AppControl; candidate: ControlCandidate; title: string; needs: TaskNeeds; settings: BridgeSettings; signal?: AbortSignal }): Promise<PreparedApp> {
  const { control, candidate, title } = opts;
  const caps = await control.capabilities();
  const plan = planBridge(caps, opts.needs, opts.settings);
  const session = await control.newSession({ title, ...(opts.signal !== undefined ? { signal: opts.signal } : {}) });
  const notes: string[] = [];
  if (!session.titledByApp) notes.push("the app does not show session names: the title travels in the first message");
  const want = { ...(candidate.modelId !== null ? { model: candidate.modelId } : {}), ...(candidate.effort !== null ? { effort: candidate.effort } : {}), ...(opts.signal !== undefined ? { signal: opts.signal } : {}) };
  let select: SelectResult = { ok: true, selected: null, effort: null };
  if (want.model !== undefined || want.effort !== undefined) select = await control.select(want);
  const verified = select.ok && (want.model === undefined || sameWord(select.selected, want.model)) && (want.effort === undefined || sameWord(select.effort, want.effort));
  if (select.note !== undefined) notes.push(select.note);
  if (verified) return { title, appId: control.appId, model: select.selected ?? candidate.modelId, effort: select.effort, session, select, plan, fellBack: false, notes };
  // Not verified: read back what the app is really on and say so.
  let current: SelectResult;
  try {
    current = await control.select({});
  } catch {
    current = { ok: false, selected: null, effort: null };
  }
  notes.push("could not verify " + (want.model ?? "the model") + (want.effort !== undefined ? " at effort " + want.effort : "") + ": using the app's current model" + (current.selected !== null ? " (" + current.selected + ")" : ""));
  return { title, appId: control.appId, model: current.selected, effort: current.effort, session, select: current, plan, fellBack: true, notes };
}

export { taskNeedsOf };
