/**
 * Calibration: small tasks with one right answer, graded automatically, so the router can
 * measure each model on this machine instead of trusting anyone's numbers.
 *
 * Coding tasks are graded by running the model's code against hidden tests. That runs in a
 * separate, locked-down process (see the server's runner), never in this one.
 */
import type { Axis } from "./profiles.js";

export interface CalibrationTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CalibrationTask {
  id: string;
  axis: Axis;
  prompt: string;
  /** Offered for tool-use tasks; the model should call it. */
  tool?: CalibrationTool;
  /** For coding tasks: tests run against the function the model wrote. */
  tests?: { fn: string; cases: Array<{ args: unknown[]; expect: unknown }> };
  /** For the rest: 0 to 1 from the model's text, or the arguments of its tool call. */
  grade?: (text: string, toolArgs?: unknown) => number;
}

/** The first fenced code block, or the whole text if there is none. */
export function extractCode(text: string): string {
  const fenced = /```(?:[a-zA-Z]+)?\s*\n([\s\S]*?)```/.exec(text);
  return (fenced?.[1] ?? text).trim();
}

/** The first JSON object in a text, fenced or not. */
export function extractJson(text: string): unknown {
  const body = extractCode(text);
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

const exact = (want: string) => (text: string) => (text.trim().replace(/[.\s]+$/, "").toLowerCase().endsWith(want.toLowerCase()) ? 1 : 0);

export const CALIBRATION_TASKS: CalibrationTask[] = [
  {
    id: "code-roman",
    axis: "coding",
    prompt: "Write a JavaScript function `toRoman(n)` that converts an integer from 1 to 3999 to a Roman numeral string. Reply with only the code in one ```js block.",
    tests: { fn: "toRoman", cases: [{ args: [1], expect: "I" }, { args: [4], expect: "IV" }, { args: [9], expect: "IX" }, { args: [58], expect: "LVIII" }, { args: [1994], expect: "MCMXCIV" }, { args: [3999], expect: "MMMCMXCIX" }] },
  },
  {
    id: "code-intervals",
    axis: "coding",
    prompt: "Write a JavaScript function `merge(intervals)` that takes an array of [start, end] pairs and returns them merged where they overlap or touch, sorted by start. Reply with only the code in one ```js block.",
    tests: { fn: "merge", cases: [{ args: [[[1, 3], [2, 6], [8, 10], [15, 18]]], expect: [[1, 6], [8, 10], [15, 18]] }, { args: [[[1, 4], [4, 5]]], expect: [[1, 5]] }, { args: [[[5, 7], [1, 2]]], expect: [[1, 2], [5, 7]] }, { args: [[]], expect: [] }] },
  },
  {
    id: "code-bugfix",
    axis: "coding",
    prompt: "This function should return the second largest distinct number in an array, or null if there isn't one, but it is wrong:\n```js\nfunction secondLargest(a) { a.sort(); return a[a.length - 2]; }\n```\nReply with a fixed `secondLargest` in one ```js block, nothing else.",
    tests: { fn: "secondLargest", cases: [{ args: [[10, 9, 8]], expect: 9 }, { args: [[5, 5, 5]], expect: null }, { args: [[1, 100, 20]], expect: 20 }, { args: [[-1, -2]], expect: -2 }, { args: [[7]], expect: null }] },
  },
  {
    id: "tool-weather",
    axis: "toolUse",
    prompt: "Use the get_forecast tool to get a 3-day forecast in Celsius for Chennai.",
    tool: {
      name: "get_forecast",
      description: "Weather forecast for a city.",
      parameters: { type: "object", properties: { city: { type: "string" }, days: { type: "integer", minimum: 1, maximum: 7 }, unit: { type: "string", enum: ["celsius", "fahrenheit"] } }, required: ["city", "days", "unit"], additionalProperties: false },
    },
    grade: (_text, args) => {
      const a = args as { city?: unknown; days?: unknown; unit?: unknown } | undefined;
      if (a === undefined) return 0;
      let score = 0;
      if (typeof a.city === "string" && /chennai/i.test(a.city)) score += 1 / 3;
      if (a.days === 3) score += 1 / 3;
      if (a.unit === "celsius") score += 1 / 3;
      return Object.keys(a).every((k) => ["city", "days", "unit"].includes(k)) ? score : score / 2;
    },
  },
  {
    id: "tool-file",
    axis: "toolUse",
    prompt: "Create a file named notes/todo.md whose content is the single line: buy milk. Use the write_file tool.",
    tool: {
      name: "write_file",
      description: "Writes a text file.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
    },
    grade: (_text, args) => {
      const a = args as { path?: unknown; content?: unknown } | undefined;
      if (a === undefined) return 0;
      return (a.path === "notes/todo.md" ? 0.5 : 0) + (typeof a.content === "string" && a.content.trim() === "buy milk" ? 0.5 : 0);
    },
  },
  {
    id: "reason-schedule",
    axis: "reasoning",
    prompt: "Three tasks take 3, 5 and 2 hours. Task B needs task A done first; task C can run any time, in parallel with anything. With two workers, what is the shortest time in hours to finish all three? A is the 3-hour task, B the 5-hour one. Think it through, then end your reply with only the number.",
    grade: exact("8"),
  },
  {
    id: "reason-logic",
    axis: "reasoning",
    prompt: "Ana is taller than Ben. Ben is taller than Chi. Dev is shorter than Chi. Eli is taller than Ana. Who is the second shortest? End your reply with only the name.",
    grade: exact("chi"),
  },
  {
    id: "reason-math",
    axis: "reasoning",
    prompt: "A shop sells pens at 3 for 40 rupees and notebooks at 25 rupees each. Ravi buys 9 pens and 4 notebooks and pays with a 500 rupee note. How much change does he get, in rupees? End your reply with only the number.",
    grade: exact("280"),
  },
  {
    id: "format-json",
    axis: "toolUse",
    prompt: 'Reply with only a JSON object, no other text, with exactly these keys: "name" (the string "Harness-Studio"), "version" (the number 2), and "tags" (an array of the strings "router" and "agent", in that order).',
    grade: (text) => {
      const doc = extractJson(text) as Record<string, unknown> | undefined;
      if (doc === undefined) return 0;
      const keys = Object.keys(doc).sort().join();
      const right = doc.name === "Harness-Studio" && doc.version === 2 && JSON.stringify(doc.tags) === '["router","agent"]';
      return (right ? 0.7 : 0) + (keys === "name,tags,version" ? 0.3 : 0);
    },
  },
];

/** The grading script for a coding task, run in a locked-down process; prints the share passed. */
export function codingGraderScript(code: string, tests: NonNullable<CalibrationTask["tests"]>): string {
  return [
    '"use strict";',
    "let passed = 0;",
    "const cases = " + JSON.stringify(tests.cases) + ";",
    "try {",
    "  const fn = (function () { " + code + "\n; return typeof " + tests.fn + ' === "function" ? ' + tests.fn + " : null; })();",
    "  for (const c of cases) {",
    "    try { if (fn !== null && JSON.stringify(fn(...JSON.parse(JSON.stringify(c.args)))) === JSON.stringify(c.expect)) passed++; } catch {}",
    "  }",
    "} catch {}",
    "process.stdout.write(String(passed / cases.length));",
  ].join("\n");
}
