/**
 * The ONE control surface the router uses for any AI application, whether it is a CLI agent, a desktop app or a chatbot. Nothing
 * per app lives behind it in the router: each transport (CLI flags read from the app's own help, the desktop UI-Automation driver)
 * implements it, and the router, the bridge and the UI only talk to this.
 *
 * Words used: a SESSION is one conversation with the app made for one task (a fresh CLI session or a new chat); a MODEL is a model the
 * app lets the user choose; EFFORT is the app's thinking / reasoning setting; the BRIDGE is Harness-Studio standing between the task and an
 * app that cannot reach something itself: it supplies files and context and runs the tools the app asks for.
 */

/** Everything an app or model can reach by itself. Unknown is false: the bridge supplies it. */
export interface AppCapabilities {
  /** Reads and writes the user's files on its own. */
  files: boolean;
  /** Runs commands on its own. */
  terminal: boolean;
  /** Searches or fetches the web on its own. */
  web: boolean;
  /** Accepts images. */
  images: boolean;
  /** Can call tools in the structured way (function calling), not only in Harness-Studio's `<tool_call>` text form. */
  structuredTools: boolean;
  /** The longest message the app takes in one go, in characters; null when unknown or not limited. */
  maxInputChars: number | null;
  /** Keeps the conversation between messages (a chat), so follow-up steps can be sent as short messages. */
  persistentChat: boolean;
  /** How these facts were learned: from the app's own help or listing, from a probe, from the registry, or assumed. */
  source: "help" | "probe" | "registry" | "assumed";
}

/** A model an application offers, as the application itself lists it. */
export interface AppModel {
  /** The app's own id or label, exactly as it shows it (the router never renames it). */
  id: string;
  label: string;
  /** False when the app shows it but the user cannot use it (not in their subscription, needs an upgrade, disabled). */
  usable: boolean;
  /** Why it is not usable, in the app's own words, when it says. */
  lockedReason?: string;
  /** True for the one currently selected. */
  selected?: boolean;
  /** The thinking / effort levels this model accepts, in the app's own words, when the app lists them. */
  effortLevels?: string[];
}

/** A session made for one task, named after its purpose. */
export interface AppSession {
  sessionId: string;
  /** The purpose title the session was given (see purposeTitle in router/purpose.ts). */
  title: string;
  /** True when the app really shows that title (a CLI session name flag, a chat renamed in the UI); false when it only carries the title in its first message. */
  titledByApp: boolean;
  /** True for a brand-new conversation; never a resumed one. */
  fresh: true;
  /** CLI transports only: arguments the runner adds to the app's command line so the session carries its name (the app's own name option, only when its help lists one). */
  launchArgs?: string[];
}

export interface SelectResult {
  ok: boolean;
  /** The model the app reports as selected after the change. */
  selected: string | null;
  /** The effort the app reports as set, when it has one. */
  effort: string | null;
  note?: string;
  /** CLI transports only: the arguments that apply the verified model and effort to the next run (a CLI has no live setting to read back). */
  launchArgs?: string[];
}

/** What the router asks of any app. Every method is optional work for the transport: `null` means "this app cannot do that". */
export interface AppControl {
  readonly appId: string;
  capabilities(): Promise<AppCapabilities>;
  /** A new conversation named after its purpose. Never resumes the user's own sessions or chats. */
  newSession(opts: { title: string; signal?: AbortSignal }): Promise<AppSession>;
  /** The models the app offers to this user right now, with which are usable on their subscription; null when the app has no model choice. */
  listModels(opts?: { signal?: AbortSignal }): Promise<AppModel[] | null>;
  /** Selects a model (and an effort) inside the app; verifies by reading back what the app now shows. */
  select(opts: { model?: string; effort?: string; signal?: AbortSignal }): Promise<SelectResult>;
}

/** Effort words from lowest to highest, as apps write them. An unknown word is placed by `effortRank` = null and never guessed. */
export const EFFORT_ORDER = ["none", "off", "minimal", "low", "medium", "med", "standard", "high", "xhigh", "extra-high", "max", "maximum", "ultra"] as const;

export function effortRank(word: string): number | null {
  const i = EFFORT_ORDER.indexOf(word.trim().toLowerCase() as (typeof EFFORT_ORDER)[number]);
  if (i < 0) return null;
  // synonyms share a rank
  const w = EFFORT_ORDER[i]!;
  if (w === "off") return EFFORT_ORDER.indexOf("none");
  if (w === "med" || w === "standard") return EFFORT_ORDER.indexOf("medium");
  if (w === "extra-high") return EFFORT_ORDER.indexOf("xhigh");
  if (w === "maximum") return EFFORT_ORDER.indexOf("max");
  return i;
}
