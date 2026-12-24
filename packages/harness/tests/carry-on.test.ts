/** A turn does not end on a command written as text or a task left half done; installed servers are named to the model. */
import { describe, expect, it } from "vitest";
import { announcesAction, asksUser, commandsInText, filesAskedFor, holdsUnreadCommand, waitsForUser } from "../src/loop/text-commands.js";
import { describeServices, parseServices } from "../src/context/local-services.js";
import { selfProtectRefusal } from "../src/tools/self-protect.js";

const tools = new Set(["Bash", "Write"]);

describe("a command written into the reply", () => {
  it("is read in the JSON form, alone or after a sentence", () => {
    const got = commandsInText('<tool_call>{"name":"Bash","arguments":{"command":"ls -la","description":"look"}}</tool_call>', tools);
    expect(got.calls).toEqual([{ name: "Bash", input: { command: "ls -la", description: "look" } }]);
    expect(got.rest).toBe("");
  });

  it("is read in the function form some models use", () => {
    const reply = "Let me start by setting up the database.\n<tool_call>\n<function=Bash>\n<parameter=command>\nps aux | grep -i mysql\n</parameter>\n<parameter=timeout>\n5000\n</parameter>\n</function>\n</tool_call>\n";
    const got = commandsInText(reply, tools);
    expect(got.calls).toEqual([{ name: "Bash", input: { command: "ps aux | grep -i mysql", timeout: 5000 } }]);
    expect(got.rest).toBe("Let me start by setting up the database.");
  });

  it("is read when a file's content has real line breaks in it, backticks and all", () => {
    const reply = '<tool_call>{"name": "Write", "arguments": {"content": "const a = `x`;\nconst b = 2;\\n", "file_path": "a.js"}}</tool_call>';
    expect(reply).toContain("\n");
    expect(commandsInText(reply, tools).calls).toEqual([{ name: "Write", input: { content: "const a = `x`;\nconst b = 2;\n", file_path: "a.js" } }]);
  });

  it("left in the text beside others is known, but not one inside a code block", () => {
    expect(holdsUnreadCommand('<tool_call>{"name": "Write", "arguments": {oops}}</tool_call>')).toBe(true);
    expect(holdsUnreadCommand('Example:\n```\n<tool_call>{"name":"Bash"}</tool_call>\n```')).toBe(false);
    expect(holdsUnreadCommand("All done.")).toBe(false);
  });

  it("is reported when it cannot be read, and nothing of it runs", () => {
    expect(commandsInText('<tool_call>{"name": "Bash", "arguments": {...}}</tool_call>', tools)).toMatchObject({ calls: [], unreadable: true });
  });

  it("is left alone inside an explanation, a code block, or for a tool that does not exist", () => {
    expect(commandsInText('Commands look like <tool_call>{"name":"Bash","arguments":{}}</tool_call> in this app.', tools).calls).toEqual([]);
    expect(commandsInText('Example:\n```\n<tool_call>{"name":"Bash","arguments":{}}</tool_call>\n```', tools).calls).toEqual([]);
    expect(commandsInText('<tool_call>{"name":"Delete","arguments":{}}</tool_call>', tools).calls).toEqual([]);
    expect(commandsInText('<tool_call>{"name":"Bash","arguments":{}}</tool_call>\nThat is how it is written.', tools)).toMatchObject({ calls: [], unreadable: false });
  });
});

describe("a reply that stops short", () => {
  it("is known by the step it announces", () => {
    expect(announcesAction("Now wait and check log.")).toBe(true);
    expect(announcesAction("MySQL runs already. Let me start by creating the database:")).toBe(true);
    expect(announcesAction("Done: the site is built. Let me know if you want changes.")).toBe(false);
    expect(announcesAction("All tests pass.")).toBe(false);
  });

  it("is left to the user when it asks or says what it needs", () => {
    expect(waitsForUser("Which port should it use?")).toBe(true);
    expect(waitsForUser("I cannot go on without the database password.")).toBe(true);
    expect(waitsForUser("Phase 1 is complete.")).toBe(false);
  });
});

describe("a command that would end the harness", () => {
  it("is refused, whatever the shell", () => {
    for (const c of ["taskkill /F /IM node.exe", "taskkill //IM node.exe //F", "powershell Stop-Process -Name node -Force", "Get-Process node | Stop-Process", "pkill -9 node", "killall node"]) expect(selfProtectRefusal(c)).toContain("Refused");
  });

  it("leaves a single process and other programs alone", () => {
    for (const c of ["taskkill /F /PID 1234", "taskkill /IM nginx.exe", "kill 4321", "node server.js", "grep node package.json"]) expect(selfProtectRefusal(c)).toBeNull();
  });
});

describe("servers installed on this computer", () => {
  it("are read from the service list, with their program folder and no arguments", () => {
    const services = parseServices(JSON.stringify({ Name: "MySQL80", State: "Running", PathName: '"C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe" --defaults-file="C:\\x\\my.ini" MySQL80' }));
    expect(services).toEqual([{ name: "MySQL80", state: "running", folder: "C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin" }]);
    const said = describeServices(services).join("\n");
    expect(said).toContain("MySQL80 (running");
    expect(said).not.toContain("my.ini");
    expect(describeServices([])).toEqual([]);
    expect(parseServices("not json")).toEqual([]);
  });
});

describe("the files a request asks for", () => {
  it("are read as written, without libraries, addresses or versions", () => {
    expect(filesAskedFor("Build a tracker with plain Node.js 22.1:\n- src/store.js: a class ({ id }) in a JSON file\n- public/index.html, public/style.css, public/app.js\n- test/store.test.js\n- package.json with scripts, and a short README.md. See https://example.com/a.html"))
      .toEqual(["src/store.js", "public/index.html", "public/style.css", "public/app.js", "test/store.test.js", "package.json", "README.md"]);
  });

  it("are none for a question or for work that makes nothing", () => {
    expect(filesAskedFor("How do I create src/store.js?")).toEqual([]);
    expect(filesAskedFor("Read notes.md and tell me what it says")).toEqual([]);
  });
});

describe("whether a reply asks the user for something", () => {
  it("looks at what it says at the end, not at code in it", () => {
    expect(asksUser("```js\nthrow new Error('cannot read it');\n```\nAll files are complete. I could not run `npm test` myself.")).toBe(false);
    expect(asksUser("Please provide the database password.")).toBe(true);
    expect(asksUser("I cannot create these files without your key.")).toBe(true);
    expect(asksUser("Which port should it use?")).toBe(true);
  });
});
