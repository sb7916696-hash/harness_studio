/**
 * What models write instead of calling a tool, in the forms the different model families use: the harness reads each of them and
 * does the work. Whole files shown in a reply are saved; examples, partial code and existing files are left alone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelInfo } from "@harness-studio/providers";
import { MockProvider } from "@harness-studio/test-support";
import { AgentLoop } from "../src/loop/agent-loop.js";
import { asksForWork, commandsInText, filesInText } from "../src/loop/text-commands.js";
import { PermissionEngine } from "../src/permissions/engine.js";
import { bashTool } from "../src/tools/bash.js";
import { readTool } from "../src/tools/read.js";
import { writeTool } from "../src/tools/write.js";

const NAMES = new Set(["Write", "Read", "Bash"]);
const WANT = [{ name: "Write", input: { file_path: "a.js", content: "let x = 1;" } }];
const JSON_CALL = '{"name": "Write", "arguments": {"file_path": "a.js", "content": "let x = 1;"}}';

describe("a tool call in the words of each model family", () => {
  const forms: Record<string, string> = {
    "Qwen, Hermes": "<tool_call>\n" + JSON_CALL + "\n</tool_call>",
    "Qwen Coder": "<function=Write>\n<parameter=file_path>\na.js\n</parameter>\n<parameter=content>\nlet x = 1;\n</parameter>\n</function>",
    "Qwen Coder, wrapped": "<tool_call>\n<function=Write>\n<parameter=file_path>a.js</parameter>\n<parameter=content>let x = 1;</parameter>\n</function>\n</tool_call>",
    "MiniMax and others": '<invoke name="Write">\n<parameter name="file_path">a.js</parameter>\n<parameter name="content">let x = 1;</parameter>\n</invoke>',
    "the same in a wrapper with a prefix": '<x:tool_calls>\n<x:invoke name="Write">\n<x:parameter name="file_path">a.js</x:parameter>\n<x:parameter name="content">let x = 1;</x:parameter>\n</x:invoke>\n</x:tool_calls>',
    "the same in function_calls": '<function_calls>\n<invoke name="Write">\n<parameter name="file_path">a.js</parameter>\n<parameter name="content">let x = 1;</parameter>\n</invoke>\n</function_calls>',
    GLM: "<tool_call>Write\n<arg_key>file_path</arg_key>\n<arg_value>a.js</arg_value>\n<arg_key>content</arg_key>\n<arg_value>let x = 1;</arg_value>\n</tool_call>",
    Mistral: "[TOOL_CALLS][" + JSON_CALL + "]",
    Llama: "<|python_tag|>" + JSON_CALL.replace("arguments", "parameters"),
    Kimi: '<|tool_calls_section_begin|><|tool_call_begin|>functions.Write:0<|tool_call_argument_begin|>{"file_path": "a.js", "content": "let x = 1;"}<|tool_call_end|><|tool_calls_section_end|>',
    "OpenAI's own shape": '<function_call>{"type": "function", "function": {"name": "Write", "arguments": "{\\"file_path\\": \\"a.js\\", \\"content\\": \\"let x = 1;\\"}"}}</function_call>',
  };
  for (const [family, reply] of Object.entries(forms)) {
    it(family, () => {
      expect(commandsInText(reply, NAMES)).toEqual({ calls: WANT, rest: "", unreadable: false });
      expect(commandsInText("I will save it now.\n\n" + reply, NAMES)).toMatchObject({ calls: WANT, rest: "I will save it now." });
    });
  }

  it("two in a row, and a name another program uses", () => {
    const reply = "[TOOL_CALLS][" + JSON_CALL + ', {"name": "run_command", "arguments": {"command": "node a.js"}}]';
    expect(commandsInText(reply, NAMES).calls).toEqual([...WANT, { name: "Bash", input: { command: "node a.js" } }]);
  });

  it("in a code block only when work was asked for, and only at the end", () => {
    const block = "Saving:\n```json\n" + JSON_CALL + "\n```";
    expect(commandsInText(block, NAMES, true)).toEqual({ calls: WANT, rest: "Saving:", unreadable: false });
    expect(commandsInText(block, NAMES).calls).toEqual([]);
    expect(commandsInText(block + "\nThat is how such a call looks.", NAMES, true).calls).toEqual([]);
    expect(commandsInText('```json\n{"name": "my-package", "version": "1.0.0"}\n```', NAMES, true).calls).toEqual([]);
  });
});

describe("files shown in a reply", () => {
  it("are found by the name above the block, in it, or in its first comment", () => {
    const reply = "Here is the site.\n\n**index.html**\n```html\n<h1>Hi</h1>\n```\n\n```js src/app.js\nconsole.log(1);\n```\n\n```css\n/* style.css */\nh1 { color: red; }\n```\n\nOpen it in a browser.";
    const { files, rest } = filesInText(reply);
    expect(files).toEqual([
      { path: "index.html", content: "<h1>Hi</h1>\n" },
      { path: "src/app.js", content: "console.log(1);\n" },
      { path: "style.css", content: "/* style.css */\nh1 { color: red; }\n" },
    ]);
    expect(rest).toContain("Open it in a browser.");
    expect(rest).not.toContain("console.log");
  });

  it("leaves out commands, partial code, blocks without a name and paths outside", () => {
    for (const reply of [
      "Run `node app.js`:\n```bash\nnode app.js\n```",
      "In app.js:\n```js\nstart();\n// ... rest of the code\n```",
      "Use a loop:\n```js\nfor (;;) {}\n```",
      "../secret.js\n```js\nx\n```",
      "Copy it from app.js to main.js:\n```js\nx\n```",
    ]) expect(filesInText(reply).files, reply).toEqual([]);
  });

  it("knows a request for work from a question", () => {
    expect(asksForWork("build a todo app")).toBe(true);
    expect(asksForWork("fix the login")).toBe(true);
    expect(asksForWork("how do I build a todo app?")).toBe(false);
    expect(asksForWork("hello")).toBe(false);
  });
});

describe("the harness does what the model only wrote", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-written-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

  const model: ModelInfo = { provider: "mock" as ModelInfo["provider"], id: "m", contextWindow: 100_000, maxOutputTokens: 1000, supportsVision: false, supportsTools: true, supportsThinking: false, source: "config" };
  const start = (mode: "bypass" | "plan", ...replies: string[]) => {
    const provider = new MockProvider({ scripts: replies.map((text) => [{ type: "text", chunks: [text] }, { type: "finish", reason: "stop" }]) });
    const loop = new AgentLoop({
      provider, auth: { getSecret: async () => null }, model, tools: [writeTool, readTool, bashTool], systemPrompt: "s", workspaceRoot: dir, mode,
      permissions: new PermissionEngine({ workspaceRoot: dir, mode, sessionId: "s" }),
    });
    return { loop, provider };
  };
  const SITE = "I've created the page for you.\n\n### index.html\n```html\n<h1>Hi</h1>\n```\n";

  it("saves the files a model only showed, and lets it carry on", async () => {
    const { loop, provider } = start("bypass", SITE, "The page is saved.");
    await loop.run("create a small web page");
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf-8")).toBe("<h1>Hi</h1>\n");
    expect(provider.requests.length).toBe(2);
  });

  it("never overwrites a file from a reply", async () => {
    fs.writeFileSync(path.join(dir, "index.html"), "mine");
    const { loop } = start("bypass", SITE, "ok", "ok", "ok");
    await loop.run("create a small web page");
    expect(fs.readFileSync(path.join(dir, "index.html"), "utf-8")).toBe("mine");
  });

  it("saves nothing for a question or in plan mode", async () => {
    await start("bypass", SITE, "ok", "ok", "ok").loop.run("how do I create a small web page?");
    await start("plan", SITE, "ok", "ok", "ok").loop.run("create a small web page");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("does not doubt an answer to a question that happens to say what was created", async () => {
    const { loop, provider } = start("bypass", "Python has been created by Guido van Rossum and is now updated every year.");
    const res = await loop.run("who made Python?");
    expect(provider.requests.length).toBe(1);
    expect(JSON.stringify(res.history)).not.toContain("nothing on your computer changed");
  });
});
