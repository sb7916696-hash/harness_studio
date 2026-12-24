/** An MCP server that answers in every shape the protocol allows, and lists its tools over two pages. Used by mcp-shapes.test.ts. */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const answers = {
  data_only: { content: [], structuredContent: { total: 3, names: ["a", "b"] } },
  empty: { content: [] },
  file: { content: [{ type: "resource", resource: { uri: "file:///notes.txt", mimeType: "text/plain", text: "line from a file" } }] },
  link: { content: [{ type: "resource_link", uri: "https://example.test/report", name: "report" }] },
  sound: { content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }, { type: "text", text: "said something" }] },
  picture: { content: [{ type: "text", text: "here" }, { type: "image", data: PNG, mimeType: "image/png" }] },
  broken: { content: [{ type: "text", text: "no such table" }], isError: true },
  needs_city: { content: [{ type: "text", text: "ok" }] },
};
const names = Object.keys(answers);
const tool = (name) => ({
  name,
  description: "answers with " + name,
  inputSchema: name === "needs_city" ? { type: "object", properties: { city: { type: "string" } }, required: ["city"] } : { type: "object", properties: {} },
});

const server = new Server({ name: "shapes", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async (req) => (req.params?.cursor === "2" ? { tools: names.slice(4).map(tool) } : { tools: names.slice(0, 4).map(tool), nextCursor: "2" }));
server.setRequestHandler(CallToolRequestSchema, async (req) => answers[req.params.name] ?? { content: [{ type: "text", text: "unknown" }], isError: true });
await server.connect(new StdioServerTransport());
