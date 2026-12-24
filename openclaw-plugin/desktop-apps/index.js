/**
 * Desktop apps for OpenClaw: ask the AI apps installed on this computer, and look at and operate any other program, all in the background.
 * Harness-Studio does the work (packages/server/src/router/desktop/operate.ts) and keeps its rules: no mouse, no window coming forward,
 * and sending, buying, deleting, signing in and accepting stay with the user.
 */
import { callHarness } from "./client.js";

const text = (description) => ({ type: "string", description });
const object = (properties, required = []) => ({ type: "object", additionalProperties: false, properties, required });
const windowField = text("Window number from desktop_list, a program name, or an AI app's id");
const findField = text("Show only controls and text that contain this");

export const TOOLS = [
  { call: "list", name: "desktop_list", description: "The open windows on this computer and the desktop AI apps that can be asked.", parameters: object({}) },
  {
    call: "ask", name: "desktop_ask",
    description: "Ask a desktop AI app (such as OpenCode, Freebuff, ChatGPT) and get its answer. Without app, the fastest ready one answers. Takes 5 to 60 seconds.",
    parameters: object({ question: text("The full question or task"), app: text("The app's id or name from desktop_list"), new_chat: { type: "boolean", description: "true starts a new chat (for another topic), false continues the last one; left out, a recent chat is continued, which is faster" } }, ["question"]),
  },
  { call: "look", name: "desktop_look", description: "What a window shows: its controls, each with a short name (e1, e2, …), and its text.", parameters: object({ window: windowField, find: findField }, ["window"]) },
  {
    call: "act", name: "desktop_act",
    description: "Work a window in the background: give all the steps you know at once. Ends with a new look at the window. Sending, buying, deleting, signing in and accepting are refused: ask the user.",
    parameters: object({
      window: windowField,
      steps: {
        type: "array", minItems: 1, maxItems: 25,
        items: object({
          do: { type: "string", enum: ["click", "type", "clear", "open", "close", "scroll", "wait"], description: "open and close are for menus and lists" },
          target: text("A control: its e-number from a look, or its name"),
          text: text("For type"),
          direction: { type: "string", enum: ["up", "down"] },
          seconds: { type: "number", description: "For wait, at most 15" },
        }, ["do"]),
      },
      find: findField,
    }, ["window", "steps"]),
  },
  { call: "open", name: "desktop_open", description: "Start an installed program out of sight; gives its window number.", parameters: object({ program: text("Its name in the Start Menu") }, ["program"]) },
];

export default {
  id: "desktop-apps",
  name: "Desktop Apps",
  description: "Ask desktop AI apps and operate other Windows programs in the background, through a running Harness-Studio.",
  register(api) {
    for (const tool of TOOLS) {
      api.registerTool({
        name: tool.name,
        label: tool.name.replace("_", " "),
        description: tool.description,
        parameters: tool.parameters,
        async execute(_id, params, signal) {
          const out = await callHarness(tool.call, params, api.pluginConfig ?? {}, signal);
          // Given back as text: a thrown error reaches the agent as "tool execution failed", without the reason.
          return { content: [{ type: "text", text: (out.ok ? "" : "Not done: ") + out.text }], details: out.details ?? { ok: false } };
        },
      });
    }
  },
};
