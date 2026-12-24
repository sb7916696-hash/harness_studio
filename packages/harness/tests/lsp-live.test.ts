/**
 * The built-in TypeScript server against real files: errors are found, a corrected file is clean again (not the old answer), hover,
 * definition, references and symbols work, and a server installed as a .cmd script starts on Windows.
 * Also: what a hook and the checker say after an edit is in the text the model reads.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startable } from "../src/lsp/client.js";
import { LspManager } from "../dist/lsp/manager.js";
import { executeToolCalls } from "../src/loop/turn-executor.js";
import { createBuiltinTools } from "../src/tools/index.js";

let dir = "";
let lsp: LspManager;
const at = (f: string) => path.join(dir, f);
beforeAll(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "harness lsp ")));
  fs.writeFileSync(at("tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, module: "ESNext", moduleResolution: "Bundler", target: "ES2022" }, include: ["*.ts"] }));
  fs.writeFileSync(at("math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  fs.writeFileSync(at("main.ts"), "import { add } from \"./math\";\nconst sum: string = add(1, 2);\nconsole.log(sum);\n");
  lsp = new LspManager({ workspaceRoot: dir, home: dir, allowed: false });
});
afterAll(async () => { await lsp.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("the built-in TypeScript server", () => {
  it("finds a type error, and sees that it is gone after the file was corrected", async () => {
    expect(await lsp.problemsAfterEdit(at("main.ts"), 25_000)).toMatch(/line 2: Type 'number' is not assignable to type 'string'/);
    fs.writeFileSync(at("main.ts"), "import { add } from \"./math\";\nconst sum: number = add(1, 2);\nconsole.log(sum);\n");
    expect(await lsp.problemsAfterEdit(at("main.ts"), 25_000)).toBeNull();
  }, 60_000);

  it("does not complain about an import whose file is not written yet", async () => {
    fs.writeFileSync(at("early.ts"), "import { later } from \"./later\";\nlater();\n");
    expect(await lsp.problemsAfterEdit(at("early.ts"), 25_000)).toBeNull();
  }, 60_000);

  it("answers hover, definition, references and symbols", async () => {
    expect(JSON.stringify((await lsp.hover(at("main.ts"), 2, 21)).result)).toContain("add(a: number, b: number): number");
    expect(JSON.stringify((await lsp.definition(at("main.ts"), 2, 21)).result)).toContain("math.ts");
    expect(((await lsp.references(at("math.ts"), 1, 17)).result as unknown[]).length).toBe(3);
    expect(JSON.stringify((await lsp.symbols("add")).results)).toContain("math.ts");
  }, 60_000);

  it.skipIf(process.platform !== "win32")("starts a server that npm installed as a .cmd file, also in a folder with a space", () => {
    fs.writeFileSync(at("my-server.cmd"), "@echo off\r\n");
    const [command, args, verbatim] = startable(at("my-server.cmd"), ["--stdio"]);
    expect(command.toLowerCase()).toContain("cmd.exe");
    expect(args[3]).toBe("\"\"" + at("my-server.cmd") + "\" \"--stdio\"\"");
    expect(verbatim).toBe(true);
  });
});

describe("what the model reads after an edit", () => {
  it("holds the hook's words and the errors in the file", async () => {
    const tools = createBuiltinTools({});
    const fired: string[] = [];
    const hooks = { fire: async (event: string) => { fired.push(event); return { blocked: false, additionalContext: event === "PostToolUse" ? ["lint: 2 warnings"] : [], systemMessages: [] }; } };
    const out = await executeToolCalls([{ kind: "tool_use", toolUseId: "t1", toolName: "Write", input: { file_path: at("bad.ts"), content: "const n: number = \"x\";\nexport { n };\n" } }], {
      tools,
      baseCtx: { workspaceRoot: dir, signal: new AbortController().signal, extra: {}, readFiles: new Map() } as never,
      emit: () => undefined,
      pipeline: { hooks: hooks as never, checkEdit: (f) => lsp.problemsAfterEdit(f, 25_000) },
    });
    const text = JSON.stringify(out.results[0]!.content);
    expect(out.results[0]!.isError ?? false, text).toBe(false);
    expect(fired).toContain("PostToolUse");
    expect(text).toContain("lint: 2 warnings");
    expect(text).toContain("bad.ts has 1 error now");
  }, 60_000);
});
