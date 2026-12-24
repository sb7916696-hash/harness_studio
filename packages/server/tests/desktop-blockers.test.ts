/** Small things that used to stop a desktop run: update notices, start pictures, refused models, lost connections, text drawn in pieces. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dismissControls, unblockApp } from "../src/router/desktop/app-assistant.js";
import { newChatControl } from "../src/router/desktop/harness-chat.js";
import { isStartScreen } from "../src/router/desktop/calibrate.js";
import { replacementModel, withoutRowButtons } from "../src/router/desktop/desktop-control.js";
import type { DesktopDriver, DesktopWindow, UiaNode } from "../src/router/desktop/driver.js";
import { contentLines, couldNotConnect, extractReply, looksBusy, stillOpening, refusesModel, retryNotice, shownAsSent } from "../src/router/desktop/heuristics.js";
import { isWindowProgram } from "../src/router/desktop/program-kind.js";

type Rect = [number, number, number, number];
let count = 0;
const node = (type: string, name: string, rect: Rect, more: Partial<UiaNode> = {}): UiaNode => ({ id: "n" + ++count, type, name, automationId: "", className: "", focusable: type === "Edit", enabled: true, offscreen: false, depth: 1, rect, ...more });
const WINDOW: Rect = [0, 0, 1200, 800];
const box = (more: Partial<UiaNode> = {}) => node("Edit", "Ask anything", [300, 700, 1100, 750], { readOnly: false, value: "", ...more });
const names = (nodes: UiaNode[]) => nodes.map((n) => n.name);
const window: DesktopWindow = { hwnd: 1, pid: 5, title: "App", className: "X", rect: WINDOW, visible: true, exePath: "C:/a/app.exe", version: "1" };

describe("a notice over the chat", () => {
  const notice = node("Text", "Freebuff was updated to 0.0.212", [500, 300, 800, 330]);

  it("is put away by its named button, whatever that button says about updating", () => {
    for (const name of ["Cancel", "Later", "Not now", "Skip this update", "Remind me later", "Dismiss", "No thanks"]) {
      expect(names(dismissControls([notice, node("Button", name, [700, 400, 800, 430])], WINDOW)), name).toEqual([name]);
    }
  });

  it("is put away by the unnamed cross in its corner, never by another icon of the app", () => {
    const cross = node("Button", "", [820, 290, 844, 314]);
    const elsewhere = node("Button", "", [20, 600, 44, 624]);
    expect(dismissControls([notice, elsewhere, cross], WINDOW)).toEqual([cross]);
    // Without a notice an unnamed icon is not touched.
    expect(dismissControls([node("Text", "Welcome back", [500, 300, 800, 330]), cross], WINDOW)).toEqual([]);
  });

  it("never installs, buys, signs in, or closes the window itself", () => {
    const nodes = [notice, ...["Update now", "Install and restart", "Upgrade to Pro", "Sign in", "Allow"].map((n, i) => node("Button", n, [500, 400 + i * 30, 700, 425 + i * 30])), node("Button", "Close", [1160, 0, 1200, 30])];
    expect(dismissControls(nodes, WINDOW)).toEqual([]);
  });

  it("is closed on the way to the message box, instead of saying there is none", async () => {
    let open = true;
    const pressed: string[] = [];
    const steps: string[] = [];
    const driver = {
      snapshot: async () => {
        const nodes = open ? [notice, node("Button", "Update now", [500, 400, 640, 430], { id: "install" }), node("Button", "Cancel", [660, 400, 780, 430], { id: "cancel" })] : [box()];
        return { seq: 1, hwnd: 1, title: "App", rect: WINDOW, nodes, truncated: false, walked: nodes.length };
      },
      invoke: async (_w: unknown, _s: number, id: string) => {
        pressed.push(id);
        if (id === "cancel") open = false;
        return id;
      },
    } as unknown as DesktopDriver;
    expect(await unblockApp(driver, window, { folder: () => "C:/p", settleMs: 1, loadMs: 50, onStep: (l) => steps.push(l) })).toBe(true);
    expect(pressed).toEqual(["cancel"]);
    expect(steps.join()).toContain('closed a notice ("Cancel")');
  });
});

describe("what an app says about itself is not an answer", () => {
  it("a model or account that cannot be used", () => {
    for (const said of ["Your Organization is currently paused. Please check your account balance.", "The model glm-5 is not available. Check your model selection.", "Error: Bad Request", "Error: Bad Request\nBad Request", "Invalid API key"]) expect(refusesModel(said), said).toBe(true);
    expect(refusesModel("221")).toBe(false);
    expect(refusesModel("The server answers Bad Request when the body is empty; send JSON instead.")).toBe(false);
    expect(refusesModel("An invalid API key gives 401. ".repeat(20))).toBe(false);
  });

  it("a connection that did not come about, and the attempt it is on", () => {
    expect(couldNotConnect("ECONNRESET: Client network socket disconnected")).toBe(true);
    expect(couldNotConnect("Error: fetch failed")).toBe(true);
    for (const said of ["The local engine took too long to respond. Try again.\nReference 35a37231-3ffa-438d-9a50-6ba4e16b944e", "Free Code could not reach its servers. Check your internet connection, then try again.", "Something went wrong. Please try again.", "Completed 1m14s\nSorry, an unknown error occurred and no response is available. You can try again later, start a new task, or switch models.\nNetwork connection failed, please check your network and retry"]) expect(couldNotConnect(said), said).toBe(true);
    for (const said of ["The server took too long because the query has no index; add one on user_id.", "The request timed out. Raise `timeout` to 30 and try again.", "221", "Try again with a smaller number."]) expect(couldNotConnect(said), said).toBe(false);
    expect(couldNotConnect("Handle ECONNRESET by retrying the request.")).toBe(false);
    const line = (name: string) => node("Text", name, [300, 400, 700, 420]);
    expect(retryNotice([line("Attempt 2 - retrying in 1s · ECONNRESET: gone")])).toEqual({ attempt: 2, reason: "ECONNRESET: gone" });
    expect(retryNotice([line("The second attempt worked")])).toBeNull();
  });

  it("'Thinking' above a finished answer is a heading, not work going on", () => {
    const prompt = node("Text", "What is 13 * 17?", [600, 200, 1000, 230]);
    const thinking = node("Text", "Thinking", [320, 260, 400, 280]);
    const answer = node("Text", "221", [320, 300, 400, 320]);
    expect(looksBusy([prompt, thinking, box()])).toBe(true);
    expect(looksBusy([prompt, thinking, answer, box()])).toBe(false);
    // While there is a Stop button the answer is still being written.
    expect(looksBusy([prompt, thinking, answer, box(), node("Button", "Stop", [1110, 700, 1140, 730])])).toBe(true);
    // Work that goes on under an answer (its next step).
    expect(looksBusy([prompt, answer, node("Text", "Working", [320, 340, 400, 360]), box()])).toBe(true);
  });

  it("a start picture is not a window without a message box", () => {
    const snap = (nodes: UiaNode[]) => ({ seq: 1, hwnd: 1, title: "App", rect: WINDOW, nodes, truncated: false, walked: nodes.length });
    expect(isStartScreen(snap([node("Window", "App", WINDOW), node("Text", "Loading…", [500, 400, 600, 420])]))).toBe(true);
    expect(isStartScreen(snap([box()]))).toBe(false);
    expect(isStartScreen(snap(["Projects", "Sessions", "Billing", "Settings", "Log in"].map((n, i) => node("Button", n, [10, i * 40, 200, i * 40 + 30]))))).toBe(false);
  });
});

describe("the conversation is read without what is beside it", () => {
  it("leaves out the draft, the status under the box and the other column", () => {
    const input = box();
    const nodes = [
      node("Text", "Old chat about birds", [10, 100, 280, 120]),
      node("Text", "221", [320, 200, 400, 220]),
      input,
      node("Text", "my unsent draft", [310, 710, 600, 730], { depth: 2 }),
      node("Text", "8%", [320, 770, 360, 790]),
    ];
    expect(contentLines(nodes)).toEqual(["221"]);
  });

  it("puts a line drawn word by word together, and keeps two lines apart", () => {
    const nodes = [node("Text", "The", [320, 200, 350, 220]), node("Text", "answer", [356, 200, 410, 220]), node("Text", "is 2", [416, 200, 450, 220]), node("Text", "21.", [450, 200, 475, 220]), node("Text", "Done", [320, 230, 370, 250]), box()];
    expect(contentLines(nodes)).toEqual(["The answer is 221.", "Done"]);
  });

  it("leaves out a sponsored card, not the answer above it", () => {
    const nodes = [node("Text", "323", [372, 490, 1170, 512]), node("Text", "Lovable", [628, 603, 672, 617]), node("Text", "Sponsored", [678, 603, 744, 617]), node("Text", "Lovable app builder", [606, 622, 1060, 642]), node("Text", "Build custom apps rapidly.", [606, 645, 1060, 663]), box()];
    expect(contentLines(nodes)).toEqual(["323"]);
  });

  it("does not take an older prompt of its own, drawn late, for the reply or for proof that this one left", () => {
    const old = "Harness-Studio chat 4533d4 (This message comes from Harness-Studio) What is 2 + 2?";
    const now = "Harness-Studio chat 4533d4 (This message comes from Harness-Studio) What is 13 * 17?";
    expect(extractReply([], [old, "221"], now, new Set()).text).toBe("221");
    const input = box();
    const drawn = node("Text", old, [600, 300, 1000, 320]);
    const key = now.slice(0, 30);
    expect(shownAsSent(key, [input], [drawn, input], [input], now)).toBe(false);
    expect(shownAsSent(key, [input], [drawn, node("Text", now, [600, 400, 1000, 420]), input], [input], now)).toBe(true);
  });

  it("takes only what follows this prompt, however the app formats it", () => {
    const prompt = "Harness-Studio chat 4533d4\n(This message comes from Harness-Studio)\n- Put it in a `fence`.\n\nWhat is 13 * 17?";
    const drawn = "Harness-Studio chat 4533d4 (This message comes from Harness-Studio) Put it in a fence . What is 13 17?";
    expect(extractReply([], ["Harness-Studio chat 4533d4 (This message comes from Harness-Studio) Older", "323", drawn, "221"], prompt, new Set()).text).toBe("221");
  });

  it("sees an answer that repeats one from a turn the app has unloaded", () => {
    const ask = (q: string) => "Harness-Studio chat 4533d4 (This message comes from Harness-Studio) " + q;
    const before = [ask("What is 17 * 19?"), "323", ask("What is 13 * 17?"), "221", "The app can make mistakes."];
    const prompt = ask("What is 19 * 17?");
    expect(extractReply(before, [ask("What is 13 * 17?"), "221", prompt, "323", "The app can make mistakes."], prompt, new Set()).text).toBe("323");
    // Nothing new yet: neither the footer nor an old answer is the reply.
    expect(extractReply(before, [...before.slice(0, 4), prompt, "The app can make mistakes."], prompt, new Set()).text).toBe("");
  });

  it("finds a new-chat control that is called New Task and drawn as a tab", () => {
    const tab = node("TabItem", "New Task", [12, 92, 252, 123]);
    expect(newChatControl([node("Text", "Tasks (1)", [24, 243, 75, 263]), tab, box()])?.id).toBe(tab.id);
    expect(newChatControl([node("Button", "New task list for groceries", [12, 92, 252, 123]), box()])).toBeUndefined();
  });

  it("does not read the clock over a reply or the small print under a chat as the answer", () => {
    const prompt = node("Text", "What is 13 * 17?", [600, 200, 1000, 230]);
    const clock = node("Text", "Processed 12s", [219, 489, 318, 515]);
    const print = node("Text", "Content generated by AI. Please verify important information.", [208, 764, 992, 800]);
    expect(looksBusy([prompt, clock, box(), print])).toBe(true);
    const answer = node("Text", "221", [219, 530, 318, 550]);
    expect(looksBusy([prompt, clock, answer, box(), print])).toBe(false);
    expect(extractReply(["What is 13 * 17?"], contentLines([prompt, clock, answer, box(), print]), "What is 13 * 17?", new Set()).text).toBe("221");
    expect(contentLines([node("Text", "You can make mistakes disappear with undo. Press Ctrl+Z after the edit and try the step again, one at a time, until the file is back to the version that you had before the change was made.", [219, 530, 918, 550]), box()])).toHaveLength(1);
  });

  it("knows an app that is still opening the chat, and one that holds a message back", () => {
    expect(stillOpening([node("Text", "Getting your workspace started…", [372, 85, 1170, 107]), box()])).toBe(true);
    expect(stillOpening([node("Text", "Getting started with Rust", [372, 85, 1170, 107]), box()])).toBe(false);
    const held = node("Text", "Wait for this conversation to finish, or stop it to continue.", [402, 514, 746, 531]);
    expect(looksBusy([node("Text", "323", [372, 100, 1170, 122]), held, box()])).toBe(true);
    expect(extractReply([], ["221", held.name], "What is 13 * 17?", new Set()).text).toBe("221");
  });

  it("says once what a frame repeats", () => {
    expect(contentLines([node("Text", "Working", [320, 200, 400, 224]), node("Text", "Working", [322, 202, 398, 222], { depth: 2 }), box()])).toEqual(["Working"]);
  });

  it("knows a message was sent by its new place in the conversation, not by the box that still shows it", () => {
    const input = box({ name: "Ask anything" });
    const inBox = node("Text", "What is 13 * 17?", [310, 710, 600, 730], { depth: 2 });
    const sent = node("Text", "What is 13 * 17?", [600, 300, 1000, 320]);
    expect(shownAsSent("What is 13 * 17?", [input, inBox], [input, inBox], [input])).toBe(false);
    expect(shownAsSent("What is 13 * 17?", [input, inBox], [sent, input], [input])).toBe(true);
  });
});

describe("another model in the app", () => {
  const model = (label: string, more: object = {}) => ({ id: label, label, usable: true, ...more });

  it("is one that costs nothing: a free one first, small before very large, else the app's own choice", () => {
    const list = [model("GPT-6 Pro"), model("Auto"), model("Nemotron Ultra 550B Free"), model("Big Pickle Free"), model("Locked Free", { usable: false })];
    expect(replacementModel(list, new Set())).toBe("Big Pickle Free");
    expect(replacementModel(list, new Set(["Big Pickle Free"]))).toBe("Nemotron Ultra 550B Free");
    expect(replacementModel(list, new Set(["Big Pickle Free", "Nemotron Ultra 550B Free"]))).toBe("Auto");
    expect(replacementModel([model("GPT-6 Pro"), model("Claude Opus $5/M")], new Set())).toBeNull();
  });

  it("a row's own button (a favourites star) is not a model", () => {
    const row = node("ListItem", "Big Pickle Free Add to favorites", [500, 100, 900, 140]);
    const star = node("Button", "Add to favorites", [860, 105, 890, 135]);
    expect(withoutRowButtons([row, star])).toEqual([row]);
  });
});

describe("isWindowProgram", () => {
  const program = (name: string, subsystem: number): string => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pe-")), name);
    const b = Buffer.alloc(300);
    b.writeUInt16LE(0x5a4d, 0);
    b.writeUInt32LE(0x80, 0x3c);
    b.writeUInt32LE(0x4550, 0x80);
    b.writeUInt16LE(subsystem, 0x80 + 24 + 68);
    fs.writeFileSync(file, b);
    return file;
  };
  it("is false for a console program (it would open a terminal), an installer and an updater", () => {
    expect(isWindowProgram(program("app.exe", 2))).toBe(true);
    expect(isWindowProgram(program("tool.exe", 3))).toBe(false);
    for (const name of ["setup.exe", "Uninstall App.exe", "updater.exe", "app-installer.exe"]) expect(isWindowProgram(program(name, 2)), name).toBe(false);
    expect(isWindowProgram("C:/not/there.exe")).toBe(true);
  });
});
