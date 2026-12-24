/**
 * THE EASE RANKING: when one product can be reached in several ways (Codex CLI and Codex desktop, Antigravity's agy and its IDE,
 * Gemini CLI and the Gemini app, OpenCode CLI and desktop, Claude Code and Claude Desktop), Harness-Studio uses the EASIEST way that works.
 * "Easy" means few moving parts and structured output, so the way breaks least: a documented interface beats a text screen scrape.
 *
 *   rank 5  official-api   the vendor's own HTTP API, or a local server the app documents (LOCAL-HTTP)
 *   rank 5  acp            Agent Client Protocol: a live structured session over stdin/stdout
 *   rank 4  cli-headless   a one-shot CLI call with structured output (`-p`, `exec`, `run`, JSON schema)
 *   rank 3  cli-pty        the CLI in a pseudo-terminal, text read back from the screen
 *   rank 2  electron-cdp   an Electron/Chromium app driven through the Chrome DevTools Protocol (router/desktop/cdp-driver.ts)
 *   rank 1  uia            the window driven through Windows UI Automation (router/desktop/uia-driver.ts)
 *
 * The first two share a rank (both are structured protocols); the list order breaks the tie, API first. The chosen way is the
 * highest-ranked one that is actually CONNECTED (proved by a test in this session or a working live session); when none is proved the
 * highest-ranked one that is PRESENT and untested is chosen as a candidate ("available, not yet proved"); a way that failed is
 * skipped, and a failure falls down the list. Every choice carries its reason, so the inventory can show why.
 *
 * Nothing in here names an app: the ways come from the registry (cli + desktop entries), the connections and the desktop manager.
 */

export type WayId = "official-api" | "acp" | "cli-headless" | "cli-pty" | "electron-cdp" | "uia";

/** Highest first. The position is the tie-breaker among equal ranks. */
export const EASE_ORDER: readonly WayId[] = ["official-api", "acp", "cli-headless", "cli-pty", "electron-cdp", "uia"];

export const EASE_RANK: Readonly<Record<WayId, number>> = { "official-api": 5, acp: 5, "cli-headless": 4, "cli-pty": 3, "electron-cdp": 2, uia: 1 };

export const WAY_LABEL: Readonly<Record<WayId, string>> = {
  "official-api": "official API / local HTTP",
  acp: "ACP (structured session)",
  "cli-headless": "headless CLI (structured output)",
  "cli-pty": "CLI in a terminal (PTY)",
  "electron-cdp": "Electron DevTools Protocol",
  uia: "Windows UI Automation",
};

/** The old transport names (desktop-scan.ts, cli-text.ts Way.transport) as ease ways. */
export function wayFromTransport(t: string | null | undefined): WayId | null {
  switch (t) {
    case "LOCAL-HTTP": case "OFFICIAL-API": return "official-api";
    case "CLI-ACP": case "acp": return "acp";
    case "CLI-HEADLESS": case "headless": return "cli-headless";
    case "PTY": return "cli-pty";
    case "ELECTRON-CDP": return "electron-cdp";
    case "DESKTOP": case "UIA": return "uia";
    default: return null;
  }
}

/** What is known of one way to one product. `connected`: true proved, false failed, null present but not tested. */
export interface WayState {
  way: WayId;
  /** The way exists on this machine (the CLI has the mode, the app has a window or a debug port...). */
  present: boolean;
  connected: boolean | null;
  /** The app or CLI id this way goes through (a product may have a CLI id and one or more desktop ids). */
  via?: string;
  note?: string;
}

export type WayVerdict = "chosen" | "connected-lower-rank" | "available-untested" | "failed" | "absent";

export interface WayChoice {
  /** The way to use, or null when no way is present and working. */
  chosen: WayId | null;
  via: string | null;
  /** True when the chosen way was proved; false when it is only the best present candidate. */
  proved: boolean;
  /** One plain sentence: which way and why, and what was skipped. */
  reason: string;
  considered: Array<{ way: WayId; verdict: WayVerdict; via?: string; note: string }>;
}

const rankKey = (w: WayId): number => EASE_ORDER.indexOf(w);

/** Picks the easiest way that works (see the file header). Pure. */
export function chooseWay(states: WayState[]): WayChoice {
  const sorted = [...states].sort((a, b) => rankKey(a.way) - rankKey(b.way));
  const working = sorted.filter((s) => s.present && s.connected === true);
  const candidate = sorted.filter((s) => s.present && s.connected === null);
  const pick = working[0] ?? candidate[0];
  const considered: WayChoice["considered"] = sorted.map((s) => {
    const verdict: WayVerdict = !s.present ? "absent" : s.connected === false ? "failed" : s === pick ? "chosen" : s.connected === true ? "connected-lower-rank" : "available-untested";
    return { way: s.way, verdict, ...(s.via !== undefined ? { via: s.via } : {}), note: s.note ?? "" };
  });
  if (pick === undefined) {
    const failed = sorted.filter((s) => s.present && s.connected === false);
    return { chosen: null, via: null, proved: false, reason: failed.length > 0 ? "no way works now: " + failed.map((s) => WAY_LABEL[s.way] + " failed" + (s.note ? " (" + s.note + ")" : "")).join("; ") : "no way in was found on this machine", considered };
  }
  const higher = sorted.filter((s) => rankKey(s.way) < rankKey(pick.way) && EASE_RANK[s.way] >= EASE_RANK[pick.way]);
  const skipped = sorted.filter((s) => rankKey(s.way) < rankKey(pick.way)).map((s) => WAY_LABEL[s.way] + " " + (!s.present ? "not present" : s.connected === false ? "failed" + (s.note ? " (" + s.note + ")" : "") : "not proved yet"));
  void higher;
  const proved = pick.connected === true;
  return {
    chosen: pick.way, via: pick.via ?? null, proved,
    reason: (proved ? "uses " : "would use ") + WAY_LABEL[pick.way] + (pick.via !== undefined ? " (" + pick.via + ")" : "") + (proved ? ": the easiest way that is connected" : ": the easiest way present, not proved yet") + (skipped.length > 0 ? "; easier ways skipped: " + skipped.join(", ") : ""),
    considered,
  };
}

/** A product: one registry entry family, with its ways and the choice among them. */
export interface ProductConnection {
  productId: string;
  name: string;
  /** Every app id (CLI agent and desktop apps) that belongs to this product. */
  members: string[];
  ways: WayState[];
  choice: WayChoice;
}

export interface ProductSource {
  /** The CLI agent's id when the product has one. */
  cliId: string | null;
  name: string;
  /** Registry ids of the desktop apps of this product (the same `cli` link). */
  desktopIds: string[];
}

/**
 * Groups registry apps into products: an app with a `cli` link joins the product of that CLI agent; every other app is its own product.
 * Pure: `registry` is app-registry.json's apps, `cliName` names a CLI agent.
 */
export function productsOf(registry: Array<{ id: string; name: string; cli?: string; desktop?: unknown }>, cliName: (id: string) => string | null): Map<string, ProductSource> {
  const out = new Map<string, ProductSource>();
  for (const a of registry) {
    const key = a.cli ?? a.id;
    const cur = out.get(key) ?? { cliId: a.cli ?? null, name: a.cli !== undefined ? (cliName(a.cli) ?? a.name) : a.name, desktopIds: [] };
    if (a.desktop !== undefined) cur.desktopIds.push(a.id);
    out.set(key, cur);
  }
  return out;
}
