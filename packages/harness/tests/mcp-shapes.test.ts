/** Every shape an MCP server may answer in reaches the model as something readable, and no tool of a long list is missed. */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpManager } from "../src/mcp/manager.js";

let mgr: McpManager;
beforeAll(async () => {
  mgr = new McpManager({ shapes: { type: "stdio", command: process.execPath, args: [path.resolve(import.meta.dirname, "fixtures", "mcp-shapes-server.mjs")] } }, { log: () => undefined });
  await mgr.connectAll();
});
afterAll(() => mgr.shutdown());
const call = (name: string, input: unknown = {}) => mgr.bridgedTools().find((t) => t.name === "mcp__shapes__" + name)!.execute(input, {} as never);

describe("MCP answers of every shape", () => {
  it("lists the tools of every page", () => expect(mgr.bridgedTools()).toHaveLength(8));
  it.each([
    ["data_only", "\"total\": 3"],
    ["empty", "Done. The tool returned no text."],
    ["file", "line from a file"],
    ["link", "https://example.test/report"],
    ["sound", "said something"],
  ])("%s", async (name, text) => {
    const out = await call(name);
    expect(out.isError ?? false).toBe(false);
    expect(out.text).toContain(text);
  });
  it("keeps a picture as a picture", async () => expect((await call("picture")).image?.mediaType).toBe("image/png"));
  it("reports the server's own error", async () => expect(await call("broken")).toMatchObject({ isError: true, text: expect.stringContaining("no such table") }));
  it("names the missing field of a call", async () => {
    const out = await call("needs_city");
    expect(out.isError).toBe(true);
    expect(out.text).toContain("city");
  });
});
