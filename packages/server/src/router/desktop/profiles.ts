/**
 * What Harness-Studio learned about how to chat with one desktop app, kept in the data dir (desktop-profiles.json): how the message
 * box was found, how a message is sent, how long the app is quiet when its reply is done, and hints for the model picker, the
 * effort control and the new-chat control. Nothing in it is a secret and nothing in it is per-app code: it is only what a
 * calibration saw. Delete an entry (or the file) and the app is calibrated again on the next Connect.
 */
import type { ChatMemory } from "./harness-chat.js";
import fs from "node:fs";
import path from "node:path";
import { namesSend, type InputSignature } from "./heuristics.js";

export interface ControlHint {
  /** UIA control type of the control that opens the popup (ComboBox, Button, MenuItem…). */
  type: string;
  name: string;
  automationId: string;
}

export interface DesktopProfile {
  appId: string;
  exe: string;
  appVersion: string | null;
  input: InputSignature;
  insert: "value" | "paste";
  send: { method: "enter" | "ctrl-enter" | "button"; button?: { name: string; automationId: string } };
  /** How long the reply stayed unchanged before it counted as finished, as measured during calibration. */
  quietMs: number;
  /** Only when learned from the UI or given as data in app-registry.json; never guessed. */
  newChatShortcut: string | null;
  newChatButton?: ControlHint;
  /** Harness-Studio's own chat in this app (harness-chat.ts). */
  chat?: ChatMemory;
  /** The same per project of the user's: one chat for each, used again until it is gone (`chat` is the one used last). */
  chats?: Record<string, ChatMemory>;
  modelPicker?: ControlHint;
  effortControl?: ControlHint;
  /** The models the app's picker listed when it was last read. */
  models?: Array<{ id: string; label: string; usable: boolean; lockedReason?: string; selected?: boolean; effortLevels?: string[] }>;
  /** Models the app could not use, and when that was seen: not tried again for a day. */
  badModels?: Record<string, number>;
  /** The model that took over from one that could not be used (its name as the app's control shows it): chosen straight away next time. */
  insteadOf?: { from: string; model: { id: string; label: string } };
  /** Largest message that went in whole, when one was tried. */
  maxInputChars?: number | null;
  calibratedAt: number;
  verifiedAt: number;
  probeMs: number;
  /** The way the profile was learned over (electron-cdp or uia); absent in profiles stored before the DevTools transport. */
  way?: "electron-cdp" | "uia";
}

interface FileShape {
  version: 1;
  profiles: Record<string, DesktopProfile>;
}

export class ProfileStore {
  private data: FileShape = { version: 1, profiles: {} };

  constructor(private readonly file: string | null) {
    if (file === null) return;
    try {
      const loaded = JSON.parse(fs.readFileSync(file, "utf8")) as FileShape;
      if (loaded.version === 1 && typeof loaded.profiles === "object" && loaded.profiles !== null) this.data = loaded;
      // Earlier versions could store a toolbar button ("Plugins", "Build", "Run command") as the send button: forgotten, so the
      // app's real one is looked for again.
      for (const p of Object.values(this.data.profiles)) {
        if (p.send.method === "button" && p.send.button !== undefined && p.send.button.name.trim() !== "" && !namesSend(p.send.button.name)) p.send = { method: "enter" };
      }
    } catch { /* none yet, or unreadable: calibrated again */ }
  }

  get(appId: string): DesktopProfile | null {
    return this.data.profiles[appId] ?? null;
  }

  list(): DesktopProfile[] {
    return Object.values(this.data.profiles);
  }

  set(profile: DesktopProfile): void {
    this.data.profiles[profile.appId] = profile;
    this.save();
  }

  update(appId: string, patch: Partial<DesktopProfile>): DesktopProfile | null {
    const cur = this.data.profiles[appId];
    if (cur === undefined) return null;
    this.data.profiles[appId] = { ...cur, ...patch };
    this.save();
    return this.data.profiles[appId]!;
  }

  remove(appId: string): boolean {
    const had = this.data.profiles[appId] !== undefined;
    delete this.data.profiles[appId];
    if (had) this.save();
    return had;
  }

  private save(): void {
    if (this.file === null) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch { /* kept in memory */ }
  }
}
