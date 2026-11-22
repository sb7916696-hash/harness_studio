/**
 * MCP demo fixture server (spec 8 / parity test #10): stdio transport,
 * SDK McpServer with zod raw-shape inputSchemas (SDK 1.32.2 rejects plain
 * JSON-Schema objects at registerTool — we verified getZodSchemaObject).
 *
 * Tools:
 *   add   — mutating by hint (readOnlyHint absent)  → gated in plan mode
 *   flag  — read-only hint (readOnlyHint: true)     → auto-allowed as read
 * Both round-trip through the harness bridge as `mcp__demo__add` /
 * `mcp__demo__flag` when the server config name is "demo".
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "harness-demo-server", version: "0.1.0" });

server.registerTool(
  "add",
  {
    title: "Add numbers",
    description: "Returns a+b (text). Non-readonly: simulates a mutating MCP tool.",
    inputSchema: { a: z.number(), b: z.number() },
    annotations: { readOnlyHint: false },
  },
  async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }),
);

server.registerTool(
  "flag",
  {
    title: "ReadOnly flag",
    description: "Returns a static marker; read-only by annotation.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => ({ content: [{ type: "text", text: "flag-ok" }] }),
);

await server.connect(new StdioServerTransport());
