/**
 * One lookup for "what framework is this desktop program", merging the two sources that used to be consulted side by side:
 *
 *   1. the registry seed: `desktop.framework` in app-registry.json (a person or a real-install check named it; it needs no folder to read),
 *   2. the cookbook fallback: `desktopSignatures` / `windowClasses` in connectors/cookbook.json, read from the install folder and window class
 *      (that is `detectFrameworks`, which probeDesktop already ran).
 *
 * Precedence, stated once: a registry seed wins. It is put first with a score above any folder signature, so `planDesktop` (which reads
 * `frameworks.find(...)` and scores) treats it as the leading fact; folder/window-class evidence for the SAME framework is kept and adds to it,
 * and evidence for a DIFFERENT framework stays in the list (after the seed) so the plan can still see a conflict instead of losing it.
 * With no seed the cookbook result is returned unchanged. Pure: nothing is read, started or changed here.
 */
import type { FrameworkEvidence } from "../../connectors/probes/desktop.js";

/** The seed's score: above every folder signature the cookbook can add up for one framework. */
export const SEED_SCORE = 20;

export interface FrameworkSeed {
  /** The registry entry's `desktop.framework` (cookbook framework names: electron, webview2, qt, wpf, java, flutter, game-engine ...). */
  framework?: string;
  /** Where the seed came from, for the evidence line (the app id). */
  source?: string;
}

export interface FrameworkLookup {
  frameworks: FrameworkEvidence[];
  /** Which source decided the first framework: the registry seed, the cookbook (folder or window class), or nothing known. */
  decidedBy: "registry-seed" | "cookbook" | "none";
}

export function lookupFramework(detected: FrameworkEvidence[], seed?: FrameworkSeed | null): FrameworkLookup {
  const name = seed?.framework?.trim().toLowerCase();
  if (name === undefined || name === "") return { frameworks: detected, decidedBy: detected.length > 0 ? "cookbook" : "none" };
  const label = "registry seed" + (seed?.source !== undefined ? " (" + seed.source + ")" : "");
  const same = detected.find((f) => f.framework === name);
  const merged: FrameworkEvidence = same !== undefined
    ? { ...same, score: same.score + SEED_SCORE, evidence: [label, ...same.evidence] }
    : { framework: name, score: SEED_SCORE, evidence: [label], note: "named by the registry entry; the install folder shows no signature for it" };
  return { frameworks: [merged, ...detected.filter((f) => f.framework !== name)], decidedBy: "registry-seed" };
}
