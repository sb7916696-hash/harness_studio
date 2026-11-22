/**
 * LSP plumbing: message framing, config merging and the Lsp tool's rendering.
 * No language server is started: the client is fed bytes and the tool gets a
 * stub manager, so these tests stay offline.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MessageDecoder, encodeMessage, uriToPath } from "../src/lsp/client.js";
import { builtinLspServers, loadLspServers, parseLspServerMap, serverForFile, commandAvailable } from "../src/lsp/servers.js";
import { lspTool } from "../src/tools/lsp.js";
import type { LspManager } from "../src/lsp/manager.js";
import type { ToolContext } from "../src/tools/registry.js";

let dir: string;

const ctx = (): ToolContext => ({ workspaceRoot: dir, readFiles: new Map(), signal: new AbortController().signal });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-lsp-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("LSP message framing", () => {
  it("encodes Content-Length in bytes, not characters", () => {
    const message = { jsonrpc: "2.0", method: "x", params: { text: "héllo" } };
    const frame = encodeMessage(message);
    const header = frame.subarray(0, frame.indexOf("\r\n\r\n")).toString("ascii");
    const bodyLength = Buffer.byteLength(JSON.stringify(message), "utf-8");
    expect(header).toBe("Content-Length: " + bodyLength);
    expect(bodyLength).toBeGreaterThan(JSON.stringify(message).length - 1);
  });

  it("reassembles a message split across chunks", () => {
    const frame = encodeMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    const decoder = new MessageDecoder();
    expect(decoder.push(frame.subarray(0, 7))).toEqual([]);
    expect(decoder.push(frame.subarray(7, 20))).toEqual([]);
    const messages = decoder.push(frame.subarray(20));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: 1, result: { ok: true } });
  });

  it("handles two messages in one chunk and ignores a broken body", () => {
    const first = encodeMessage({ jsonrpc: "2.0", method: "a" });
    const second = encodeMessage({ jsonrpc: "2.0", method: "b" });
    const broken = Buffer.concat([
      Buffer.from("Content-Length: 4\r\n\r\n", "ascii"),
      Buffer.from("nope", "ascii"),
    ]);
    const messages = new MessageDecoder().push(Buffer.concat([first, second, broken]));
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => ("method" in m ? m.method : ""))).toEqual(["a", "b"]);
  });

  it("turns file URIs back into OS paths", () => {
    const file = path.join(dir, "a b.ts");
    expect(uriToPath("file:///" + file.replace(/\\/g, "/").replace(/^\//, ""))).toBe(file);
  });
});

describe("language server config", () => {
  it("reads a documented server map and normalizes extensions", () => {
    const parsed = parseLspServerMap(
      {
        ts: { command: "typescript-language-server", args: ["--stdio"], extensionToLanguage: { ts: "typescript", ".TSX": "typescriptreact" } },
      },
      "user",
      "settings.json",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.servers).toHaveLength(1);
    expect(parsed.servers[0]).toMatchObject({
      id: "ts",
      command: "typescript-language-server",
      args: ["--stdio"],
      extensionToLanguage: { ".ts": "typescript", ".tsx": "typescriptreact" },
      source: "user",
    });
  });

  it("reports a broken entry instead of guessing", () => {
    const parsed = parseLspServerMap(
      {
        good: { command: "x", args: [], extensionToLanguage: { ".py": "python" } },
        noCommand: { extensionToLanguage: { ".rb": "ruby" } },
        noLanguage: { command: "y" },
      },
      "plugin",
      ".lsp.json",
    );
    expect(parsed.servers.map((s) => s.id)).toEqual(["good"]);
    expect(parsed.errors.join("\n")).toContain("noCommand needs a command");
    expect(parsed.errors.join("\n")).toContain("noLanguage needs extensionToLanguage");
  });

  it("keeps env only when it is valid, and accepts an entry without env", () => {
    const parsed = parseLspServerMap(
      {
        plain: { command: "a", extensionToLanguage: { ".py": "python" } },
        withEnv: { command: "b", env: { VIRTUAL_ENV: "/venv" }, extensionToLanguage: { ".py": "python" } },
        badEnv: { command: "c", env: { N: 1 }, extensionToLanguage: { ".py": "python" } },
      },
      "project",
      "lsp.json",
    );
    expect(parsed.servers.map((s) => s.id)).toEqual(["plain", "withEnv"]);
    expect(parsed.servers.find((s) => s.id === "withEnv")?.env).toEqual({ VIRTUAL_ENV: "/venv" });
    expect(parsed.errors.join("\n")).toContain("badEnv.env must be a map of strings");
  });

  it("merges built-ins, user and project entries by id, project only when allowed", () => {
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, ".harness"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".harness", "settings.json"),
      JSON.stringify({ lspServers: { typescript: { command: "my-ts", args: ["--stdio"], extensionToLanguage: { ".ts": "typescript" } } } }),
    );
    fs.writeFileSync(
      path.join(dir, ".lsp.json"),
      JSON.stringify({ typescript: { command: "project-ts", args: [], extensionToLanguage: { ".ts": "typescript" } }, ruby: { command: "solargraph", args: ["stdio"], extensionToLanguage: { ".rb": "ruby" } } }),
    );

    const trusted = loadLspServers({ workspaceRoot: dir, home, allowed: true });
    const ts = trusted.servers.find((s) => s.id === "typescript");
    expect(ts?.command).toBe("project-ts");
    expect(ts?.source).toBe("project");
    expect(trusted.servers.some((s) => s.id === "ruby")).toBe(true);
    expect(trusted.servers.some((s) => s.id === "pyright")).toBe(true);
    expect(serverForFile(trusted.servers, path.join(dir, "main.rb"))?.id).toBe("ruby");

    const restricted = loadLspServers({ workspaceRoot: dir, home, allowed: false });
    expect(restricted.servers.find((s) => s.id === "typescript")?.command).toBe("my-ts");
    expect(restricted.servers.some((s) => s.id === "ruby")).toBe(false);
  });

  it("lists the built-in servers without pretending they are installed", () => {
    const builtins = builtinLspServers();
    expect(builtins.map((s) => s.id)).toEqual(expect.arrayContaining(["typescript", "pyright", "gopls", "rust-analyzer", "clangd", "lua", "bash"]));
    expect(builtins.every((s) => s.install !== undefined)).toBe(true);
    // A command that cannot exist on either platform must report false.
    expect(commandAvailable("thevel-definitely-not-installed-xyz")).toBe(false);
  });
});

describe("Lsp tool", () => {
  function manager(overrides: Partial<Record<keyof LspManager, unknown>> = {}): LspManager {
    const spec = { id: "typescript", command: "typescript-language-server", source: "built-in" as const, args: ["--stdio"], extensionToLanguage: { ".ts": "typescript" } };
    return {
      diagnostics: async () => ({
        spec,
        absPath: path.join(dir, "src", "a.ts"),
        diagnostics: [
          {
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
            severity: 1,
            source: "ts",
            code: 2322,
            message: "Type 'string' is not assignable to type 'number'.",
          },
        ],
      }),
      hover: async () => ({ spec, result: { contents: { kind: "markdown", value: "**const** x: `number`" } } }),
      definition: async () => ({ spec, result: [{ uri: "file:///" + path.join(dir, "src", "b.ts").replace(/\\/g, "/").replace(/^\//, ""), range: { start: { line: 4, character: 1 } } }] }),
      references: async () => ({ spec, result: [] }),
      symbols: async () => ({ specs: [spec], results: [{ spec, result: [{ name: "main", kind: 12, location: { uri: "file:///" + path.join(dir, "src", "c.ts").replace(/\\/g, "/").replace(/^\//, ""), range: { start: { line: 0, character: 0 } } } }] }] }),
      ...overrides,
    } as unknown as LspManager;
  }

  it("renders diagnostics with 1-based positions", async () => {
    const tool = lspTool(manager());
    const out = await tool.execute({ action: "diagnostics", file: "src/a.ts" }, ctx());
    expect(out.isError).toBe(false);
    expect(out.text).toContain("src/a.ts: 1 diagnostic (typescript)");
    expect(out.text).toContain("2:3 error 2322 [ts] Type 'string' is not assignable");
  });

  it("renders hover as markdown and definitions as relative paths", async () => {
    const tool = lspTool(manager());
    const hover = await tool.execute({ action: "hover", file: "src/a.ts", line: 2, character: 3 }, ctx());
    expect(hover.text).toContain("**const** x: `number`");
    const def = await tool.execute({ action: "definition", file: "src/a.ts", line: 2, character: 3 }, ctx());
    expect(def.text).toContain("src/b.ts:5:2");
  });

  it("asks for a file and a position instead of guessing", async () => {
    const tool = lspTool(manager());
    const noFile = await tool.execute({ action: "diagnostics" }, ctx());
    expect(noFile.isError).toBe(true);
    expect(noFile.text).toContain("Give a file");
    const noPosition = await tool.execute({ action: "references", file: "src/a.ts" }, ctx());
    expect(noPosition.isError).toBe(true);
    expect(noPosition.text).toContain("needs line and character");
  });

  it("refuses a path outside the workspace", async () => {
    const tool = lspTool(manager());
    const out = await tool.execute({ action: "diagnostics", file: "../../etc/passwd" }, ctx());
    expect(out.isError).toBe(true);
    expect(out.text).toContain("escapes the workspace");
  });

  it("reports an uninstalled server as a tool error, not a crash", async () => {
    const tool = lspTool(manager({
      diagnostics: async () => { throw new Error("typescript-language-server is not installed or not on PATH"); },
    }));
    const out = await tool.execute({ action: "diagnostics", file: "src/a.ts" }, ctx());
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not installed");
  });
});
