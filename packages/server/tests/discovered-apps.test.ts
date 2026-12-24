/** Unknown AI desktop apps: judged once by the model, listed switched off. The model and the programs are stand-ins. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { DiscoveredApp } from "../src/desktop-scan.js";
import { foundId, judgePrograms, loadVerdicts } from "../src/router/desktop/discovered.js";
import { desktopAppsFrom } from "../src/router/desktop/index.js";
import { RouterSettings } from "../src/router/settings.js";
import { SettingsController } from "../src/settings.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "found-apps-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const found = (id: string, file: string | null): DiscoveredApp =>
  ({ id, name: id.replace("candidate:", ""), kind: "gui", path: file, running: false, sources: [], evidence: [], transport: null, status: "candidate", reasonCode: "UNRECOGNIZED_CANDIDATE", humanReason: "", fixHint: "", ways: [] }) as DiscoveredApp;

const apps = [found("candidate:newchat", "C:/a/newchat.exe"), found("candidate:aidriver", "C:/a/aidriver.exe"), found("candidate:folder", "C:/a/folder")];

describe("an AI app the registry does not know", () => {
  const file = path.join(root, "app-judgments.json");

  it("is judged once; a model that cannot be reached leaves it to a later scan", async () => {
    const asked: string[] = [];
    const describe = async () => "NewChat | AI assistant | Someone";
    await judgePrograms(apps, { file, describe, ask: async () => null });
    expect(loadVerdicts(file)).toEqual({});
    const ask = async (_s: string, question: string) => {
      asked.push(question.split("\n")[0]!);
      return question.includes("newchat") ? 0 : 1;
    };
    await judgePrograms(apps, { file, describe, ask });
    await judgePrograms(apps, { file, describe, ask });
    // The folder has no program file, so it is never asked about.
    expect(asked).toEqual(["Program name: newchat", "Program name: aidriver"]);
  });

  it("is listed only when judged a chat app, and stays off until the user switches it on", () => {
    const list = desktopAppsFrom(() => apps, () => loadVerdicts(file))();
    const mine = list.filter((a) => a.id.startsWith("found-"));
    expect(mine.map((a) => a.id)).toEqual([foundId("candidate:newchat")]);
    expect(mine[0]).toMatchObject({ exe: "newchat.exe", installed: true, desktop: { capabilities: { files: false } } });
    const settings = new RouterSettings(new SettingsController({ workspaceRoot: root, userHome: root, isProjectTrusted: () => false, log: () => undefined }));
    expect(settings.desktopAllowed("found-newchat")).toBe(false);
  });

  it("is listed when the user added it by path, even before the model judges it, and is still off", () => {
    const added = [{ ...found("candidate:freecode", "C:/a/freecode.exe"), sources: ["added by you"] }];
    const list = desktopAppsFrom(() => added, () => ({}))();
    expect(list.filter((a) => a.id.startsWith("found-")).map((a) => a.id)).toEqual([foundId("candidate:freecode")]);
    const settings = new RouterSettings(new SettingsController({ workspaceRoot: root, userHome: root, isProjectTrusted: () => false, log: () => undefined }));
    expect(settings.desktopAllowed(foundId("candidate:freecode"))).toBe(false);
  });
});
