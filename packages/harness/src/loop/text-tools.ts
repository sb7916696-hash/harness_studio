/**
 * Tools for a model that cannot call them, or does not. The model only has to write; the harness reads what it wrote and does the
 * work. Its request carries the tools as plain text and the conversation without tool messages, and it answers with
 *
 *   <tool_call>{"name": "Write", "arguments": {"file_path": "a.js", "content": "..."}}</tool_call>
 *
 * which text-commands.ts turns back into ordinary tool calls: same permissions, checkpoints and results as any other.
 */
import type { CanonicalMessage } from "@harness-studio/shared";
import type { BuiltinTool } from "../tools/registry.js";
import { schemaOf } from "../tools/repair.js";

type ContentBlock = CanonicalMessage["blocks"][number];
type Schema = { properties?: Record<string, { type?: unknown; enum?: unknown }>; required?: string[] };

function signature(tool: BuiltinTool): string {
  const schema = (schemaOf(tool) ?? {}) as Schema;
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {}).map(([name, p]) => {
    const type = Array.isArray(p.enum) && p.enum.length <= 12 ? p.enum.map((v) => JSON.stringify(v)).join("|") : typeof p.type === "string" ? p.type : "";
    return name + (required.has(name) ? "" : "?") + (type === "" ? "" : ": " + type);
  });
  return tool.name + "(" + fields.join(", ") + ")";
}

/** The tools and how to use them, for the system prompt. */
export function textToolsPrompt(tools: readonly BuiltinTool[]): string {
  const lines = tools.map((t) => "- " + signature(t) + ": " + t.description.split("\n")[0]!.slice(0, 200));
  return [
    "# Using tools",
    "You work on the user's computer through the tools below. To use one, write a command in your reply exactly like this, as plain text and not in a code block:",
    "",
    '<tool_call>{"name": "Write", "arguments": {"file_path": "notes/today.md", "content": "First line\\nSecond line"}}</tool_call>',
    "",
    "It is run for you and its result comes back in the next message. Rules:",
    "- The part inside is one valid JSON object: write line breaks in strings as \\n and quotes as \\\".",
    "- You may send several commands in one reply, one after another, as the last thing in the reply.",
    "- Only these commands change anything. Code shown in a reply is not saved, and nothing ran unless a RESULT shows it: never say something is done before that.",
    "- When the work is finished, answer without a command.",
    "",
    "Tools (a parameter with ? may be left out):",
    ...lines,
  ].join("\n");
}

/** The conversation for a request without tools: calls as the commands they are, results as what the user side says. */
export function withoutToolMessages(messages: readonly CanonicalMessage[]): CanonicalMessage[] {
  return messages.map((m) => {
    if (!m.blocks.some((b) => b.kind === "tool_use" || b.kind === "tool_result")) return m;
    const blocks: ContentBlock[] = [];
    for (const b of m.blocks) {
      if (b.kind === "tool_use") blocks.push({ kind: "text", text: "<tool_call>" + JSON.stringify({ name: b.toolName, arguments: b.input }) + "</tool_call>" });
      else if (b.kind === "tool_result") {
        const text = b.content.flatMap((c) => (c.kind === "text" ? [c.text] : [])).join("\n");
        blocks.push({ kind: "text", text: "RESULT (" + (b.isError === true ? "error" : "ok") + "):\n" + text });
        for (const c of b.content) if (c.kind === "image") blocks.push(c);
      } else blocks.push(b);
    }
    return { ...m, blocks };
  });
}
