/** A short follow-up stays part of its task: it keeps its tools and difficulty, and slow apps lose points. */
import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "@harness-studio/shared";
import { ALLOWANCE_POINTS, carriedRating, isNewPrompt, ongoingWork, quickPoints, slowPoints } from "../src/router/models.js";
import { isConversation, ratePrompt } from "../src/router/rate.js";
import { isExample, parseReply } from "../src/router/cli-text.js";
import { closingCommands } from "../src/acp.js";

const user = (text: string): CanonicalMessage => ({ id: "u" + text.length, role: "user", blocks: [{ kind: "text", text }] }) as CanonicalMessage;
const acted: CanonicalMessage = { id: "a", role: "assistant", blocks: [{ kind: "tool_use", toolUseId: "t1", toolName: "Read", input: {} }] } as CanonicalMessage;

describe("a follow-up in work under way", () => {
  const first = "hey in this directory, i attachted the masterprompt as .md file. use it and build it";

  it("is never small talk when it asks for something", () => {
    for (const t of ["hey finish the abalnce tasks,", "okey do the rest", "just do it", "hey you just doing only mysql"]) expect(isConversation(t)).toBe(false);
    for (const t of ["ok thanks", "hey there", "thanks a lot"]) expect(isConversation(t)).toBe(true);
  });

  it("is as hard as the task it continues", () => {
    expect(ratePrompt(first).level).toBe("hard");
    const messages = [user(first), acted, user("okey do the rest")];
    expect(ongoingWork(messages)).toBe(true);
    expect(carriedRating(messages, ratePrompt("okey do the rest")).level).toBe("hard");
  });

  it("is not carried into a first message", () => {
    expect(ongoingWork([user("do the rest")])).toBe(false);
    expect(carriedRating([user("do the rest")], ratePrompt("do the rest")).level).toBe("easy");
  });
});

describe("a command with line breaks inside its text", () => {
  it("is read beside the others, so no file is silently left out", () => {
    const reply = '<tool_call>{"name":"Write","arguments":{"file_path":"a.js","content":"one\ntwo"}}</tool_call>\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>';
    const got = parseReply(reply);
    expect(got.calls.map((c) => c.name)).toEqual(["Write", "Bash"]);
    expect(got.calls[0]!.args).toEqual({ file_path: "a.js", content: "one\ntwo" });
    expect(got.text).toBe("");
  });
});

describe("an earlier command quoted by the model", () => {
  const old = '<tool_call>{"name":"Bash","arguments":{"command":"npm start"}}</tool_call>';

  it("never runs again from an answer", () => {
    expect(parseReply("YOU: " + old + "\nRESULT (ok): started").calls).toEqual([]);
    expect(parseReply("2. I ran `" + old + "` earlier.").calls).toEqual([]);
    expect(parseReply("Starting it now.\n" + old).calls).toHaveLength(1);
  });

  it("never runs from the model's reasoning unless the reasoning ends with it", () => {
    expect(closingCommands("Earlier: " + old + " and it failed. Let me think.")).toBe("");
    expect(closingCommands("I must write it.\nYOU: " + old)).toBe("");
    expect(closingCommands("I will start it.\n" + old + "\n")).toContain("npm start");
  });
});

describe("a command that is only an example", () => {
  it("is known: the instructions' own, or one with dots for its content", () => {
    expect(isExample({ name: "Write", args: { file_path: "hello.js", content: "console.log(1)" } })).toBe(true);
    expect(isExample({ name: "Bash", args: { command: "..." } })).toBe(true);
    expect(isExample({ name: "Write", args: { file_path: "hello.js", content: "console.log('hello')" } })).toBe(false);
    expect(isExample({ name: "Bash", args: { command: "ls ..." } })).toBe(false);
  });
});

describe("a reminder from the harness", () => {
  const note = user("<harness_reminder>\nYour task list still has 2 unfinished items.\n</harness_reminder>");

  it("is not a new request: nothing is rated or questioned again", () => {
    expect(isNewPrompt([user("build it"), acted, note])).toBe(false);
    expect(isNewPrompt([user("build it")])).toBe(true);
    // The same kind of note right behind the user's own words (skills that fit the task) does not hide them.
    expect(isNewPrompt([user("build it"), acted, user("now add a login"), note])).toBe(true);
    expect(isNewPrompt([note])).toBe(false);
  });

  it("does not set the task's difficulty", () => {
    const messages = [user("build the whole project from scratch with authentication"), acted, note, user("do the rest")];
    expect(carriedRating(messages, ratePrompt("do the rest")).level).toBe("hard");
  });
});

describe("which allowance is spent first", () => {
  it("is the small free ones, with paid use and this computer's model last", () => {
    expect(ALLOWANCE_POINTS.free).toBeGreaterThan(ALLOWANCE_POINTS.unknown);
    expect(ALLOWANCE_POINTS.unknown).toBeGreaterThan(ALLOWANCE_POINTS.login);
    expect(ALLOWANCE_POINTS.login).toBeGreaterThan(ALLOWANCE_POINTS.paid);
    expect(ALLOWANCE_POINTS.paid).toBeGreaterThan(ALLOWANCE_POINTS.local);
  });
});

describe("an app with slow steps", () => {
  it("loses points only past half a minute, up to a limit", () => {
    expect(quickPoints(undefined)).toBe(0);
    expect(quickPoints(9_000)).toBeGreaterThan(quickPoints(15_000));
    expect(quickPoints(30_000)).toBe(0);
    expect(slowPoints(undefined)).toBe(0);
    expect(slowPoints(30_000)).toBe(0);
    expect(slowPoints(80_000)).toBe(10);
    expect(slowPoints(3_600_000)).toBe(30);
  });
});

describe("how hard a message is", () => {
  it("does not take words inside a request for a small question", () => {
    expect(ratePrompt("Test the site and fix what does not work.").level).not.toBe("easy");
    expect(ratePrompt("Build a todo list app with an API and tests").level).not.toBe("easy");
    expect(ratePrompt("Use two subagents: one reviews src/store.js, the other reviews public/app.js").level).toBe("medium");
    expect(ratePrompt("Use two subagents to review src/store.js and src/server.js. Then list both findings.").level).toBe("medium");
    expect(ratePrompt("What does this function do?").level).toBe("easy");
    expect(ratePrompt("Please explain the code in main.ts").level).toBe("easy");
    expect(ratePrompt("hi. list the files here").level).toBe("easy");
  });

  it("keeps the task's difficulty for a long message that says it goes on", () => {
    const long = "Continue with the last step: " + "start the server, open the site and look at each part of it, ".repeat(6);
    const messages = [user("build the whole project from scratch with authentication"), acted, user(long)];
    expect(carriedRating(messages, ratePrompt(long)).level).toBe("hard");
  });
});
