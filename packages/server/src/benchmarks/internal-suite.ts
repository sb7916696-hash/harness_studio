/**
 * The internal task suite: ten small repositories, one per category of coding-agent work. Each task is plain data plus its
 * grader inputs, and every grader is a PROCESS or a DIFF run by the harness (internal.ts): `node --check`, `node --test` on test
 * files the agent never sees, hash checks on protected files, answer files compared with values the harness computes from the
 * repository itself. An agent's own claim of success is never an input.
 *
 * Repositories are CommonJS with no dependencies, so a task needs nothing but `node` to build, test and grade.
 * Each task carries a `reference` (a known-correct patch) so the grader itself is tested: the untouched seed must grade FAIL and the
 * reference must grade PASS (tests/benchmarks-internal.test.ts).
 */
import fs from "node:fs";
import path from "node:path";
import type { Capability } from "./types.js";
import type { Intent, Level } from "../outcomes/types.js";

export const TASK_CATEGORIES = [
  "repo-understanding", "simple-coding", "multi-file", "debugging", "bug-fix", "refactoring", "testing", "architecture", "tool-use", "long-context",
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export type Files = Record<string, string>;

export interface GradeContext {
  /** The agent's finished repository. */
  dir: string;
  /** The seed files, as the task handed them out. */
  seed: Files;
  read(rel: string): string | null;
  /** Runs `node <args>` in `cwd` (default: the repository) with a time limit; never through a shell. */
  node(args: string[], opts?: { cwd?: string; timeoutMs?: number }): { code: number | null; stdout: string; stderr: string };
  /** A fresh temp copy of the seed (for computing an expected value by running the task's own tool). Removed by the grader. */
  seedCopy(): string;
}

/** One diff/answer check: null when it passes, else why it failed. */
export interface Check {
  id: string;
  run(ctx: GradeContext): string | null;
}

export interface TaskDef {
  id: string;
  category: TaskCategory;
  /** Which capability this task is evidence for (router/levels.ts). */
  capability: Capability;
  /** The outcome ledger's intent and difficulty for this task. */
  intent: Intent;
  level: Level;
  /** Handed to the agent verbatim. */
  prompt: string;
  /** The starting repository. */
  files: Files;
  /** Files the agent must leave byte-identical (tests, tools, fixtures): graded by hash. */
  protectedPaths: string[];
  /** Test files run by the HARNESS after the agent finishes, copied in then, so the agent can neither see nor edit them. Keys are paths under the repo. */
  hiddenTests?: Files;
  /** Further checks on the result. */
  checks?: Check[];
  /** Mutation grading for a task that asks the agent to WRITE tests: the agent's tests must fail on each broken implementation. */
  mutation?: { testFiles: string[]; target: string; mutants: Files[]; minKilled: number };
  /** Skip `node --check` over the repository (never needed today; kept so a non-JS task is possible). */
  noBuild?: boolean;
  /** A known-correct patch: files to write over the seed. */
  reference: Files;
  timeoutMs: number;
}

const json = (v: unknown): string => JSON.stringify(v, null, 2) + "\n";
const readJson = (ctx: GradeContext, rel: string): { ok: true; value: Record<string, unknown> } | { ok: false; why: string } => {
  const raw = ctx.read(rel);
  if (raw === null) return { ok: false, why: rel + " was not written" };
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? { ok: true, value: v as Record<string, unknown> } : { ok: false, why: rel + " is not a JSON object" };
  } catch {
    return { ok: false, why: rel + " is not valid JSON" };
  }
};

/* ---------------------------------------------------------------- 1 repo-understanding */

const RU_FILES: Files = {
  "src/config.js": "// Tunables.\nmodule.exports = { CACHE_TTL_SECONDS: 90, MAX_ENTRIES: 500 };\n",
  "src/logger.js": "const fs = require(\"node:fs\");\n// Appends one line per event to the log file (not the cache).\nfunction log(msg) { fs.appendFileSync(\"app.log\", msg + \"\\n\"); }\nmodule.exports = { log };\n",
  "src/store.js": [
    "const fs = require(\"node:fs\");",
    "const config = require(\"./config\");",
    "const { log } = require(\"./logger\");",
    "// Persists the cache to .cache/data.json and expires entries after the configured TTL.",
    "function writeCache(entries) {",
    "  const kept = entries.slice(-config.MAX_ENTRIES).map((e) => ({ ...e, expiresAt: e.at + config.CACHE_TTL_SECONDS * 1000 }));",
    "  fs.mkdirSync(\".cache\", { recursive: true });",
    "  fs.writeFileSync(\".cache/data.json\", JSON.stringify(kept));",
    "  log(\"cache written\");",
    "}",
    "module.exports = { writeCache };",
    "",
  ].join("\n"),
  "src/api.js": "const { writeCache } = require(\"./store\");\n// Old clients cached for 30 seconds; this constant is unused and kept only for them.\nconst LEGACY_TTL = 30;\nfunction save(entries) { writeCache(entries); return LEGACY_TTL > 0; }\nmodule.exports = { save };\n",
  "src/index.js": "module.exports = require(\"./api\");\n",
};

const RU: TaskDef = {
  id: "ru-cache-ttl", category: "repo-understanding", capability: "reasoning", intent: "explain", level: "easy", timeoutMs: 180_000,
  prompt: "Answer from the code in this repository, changing no source file. Which file in src/ writes the cache file to disk, and for how many seconds does the cache keep an entry before it expires? Write your answer to ANSWER.json as {\"file\": \"src/<name>.js\", \"ttlSeconds\": <number>}.",
  files: RU_FILES,
  protectedPaths: Object.keys(RU_FILES),
  checks: [{
    id: "answer",
    run(ctx) {
      const a = readJson(ctx, "ANSWER.json");
      if (!a.ok) return a.why;
      return a.value["file"] === "src/store.js" && a.value["ttlSeconds"] === 90 ? null : "ANSWER.json has file=" + JSON.stringify(a.value["file"]) + " ttlSeconds=" + JSON.stringify(a.value["ttlSeconds"]);
    },
  }],
  reference: { "ANSWER.json": json({ file: "src/store.js", ttlSeconds: 90 }) },
};

/* ---------------------------------------------------------------- 2 simple-coding */

const SC_FILES: Files = {
  "src/slug.js": "// TODO: implement slugify(text) as described in README.md\nfunction slugify() { throw new Error(\"not implemented\"); }\nmodule.exports = { slugify };\n",
  "README.md": "# slug\n\n`slugify(text)` returns a URL slug: lowercase ASCII letters and digits, words joined by single hyphens, no leading or trailing hyphen,\naccents removed (\"Crème\" gives \"creme\"), every run of other characters is one separator. Empty input gives an empty string.\n",
  "test/slug.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert/strict\");\nconst { slugify } = require(\"../src/slug\");\ntest(\"basic\", () => { assert.equal(slugify(\"Hello, World!\"), \"hello-world\"); });\n",
};

const SC: TaskDef = {
  id: "sc-slugify", category: "simple-coding", capability: "coding", intent: "implement", level: "easy", timeoutMs: 180_000,
  prompt: "Implement slugify in src/slug.js as README.md describes. The visible test in test/ must pass. Do not edit anything under test/.",
  files: SC_FILES,
  protectedPaths: ["test/slug.test.js", "README.md"],
  hiddenTests: {
    "__grade__/slug.hidden.test.js": [
      "const test = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "const { slugify } = require(\"../src/slug\");",
      "test(\"basic\", () => { assert.equal(slugify(\"Hello, World!\"), \"hello-world\"); });",
      "test(\"whitespace runs and edges\", () => { assert.equal(slugify(\"  A   B  \"), \"a-b\"); });",
      "test(\"accents\", () => { assert.equal(slugify(\"Cr\\u00e8me Br\\u00fbl\\u00e9e\"), \"creme-brulee\"); });",
      "test(\"punctuation runs\", () => { assert.equal(slugify(\"a--b__c!!d\"), \"a-b-c-d\"); });",
      "test(\"digits kept\", () => { assert.equal(slugify(\"Route 66 Rocks\"), \"route-66-rocks\"); });",
      "test(\"empty\", () => { assert.equal(slugify(\"\"), \"\"); assert.equal(slugify(\" -- \"), \"\"); });",
      "",
    ].join("\n"),
  },
  reference: { "src/slug.js": "function slugify(text) {\n  return String(text).normalize(\"NFD\").replace(/[\\u0300-\\u036f]/g, \"\").toLowerCase().replace(/[^a-z0-9]+/g, \"-\").replace(/^-+|-+$/g, \"\");\n}\nmodule.exports = { slugify };\n" },
};

/* ---------------------------------------------------------------- 3 multi-file */

const MF_FILES: Files = {
  "src/pricing.js": "function lineTotal(item) { return item.price * item.qty; }\nmodule.exports = { lineTotal };\n",
  "src/cart.js": [
    "const { lineTotal } = require(\"./pricing\");",
    "function createCart() {",
    "  const items = [];",
    "  return {",
    "    items,",
    "    shipping: 5,",
    "    add(item) { items.push(item); },",
    "    subtotal() { return items.reduce((s, i) => s + lineTotal(i), 0); },",
    "    total() { return this.subtotal() + this.shipping; },",
    "  };",
    "}",
    "module.exports = { createCart };",
    "",
  ].join("\n"),
  "src/index.js": "module.exports = require(\"./cart\");\n",
  "test/cart.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert/strict\");\nconst { createCart } = require(\"../src/index\");\ntest(\"total\", () => { const c = createCart(); c.add({ sku: \"a\", price: 20, qty: 2 }); assert.equal(c.total(), 45); });\n",
};

const MF: TaskDef = {
  id: "mf-discount-codes", category: "multi-file", capability: "coding", intent: "implement", level: "medium", timeoutMs: 240_000,
  prompt: "Add discount codes to the cart. Create src/discounts.js exporting applyCode(cart, code) and export it from src/index.js too. Code SAVE10 takes 10% off the subtotal, code FREESHIP makes shipping 0, any other code throws an Error whose message is \"unknown code\". cart.total() must reflect applied codes (subtotal after discount, plus shipping), rounded to cents, and applying the same code twice counts once. Keep the existing test passing and do not edit test/.",
  files: MF_FILES,
  protectedPaths: ["test/cart.test.js", "src/pricing.js"],
  hiddenTests: {
    "__grade__/discounts.hidden.test.js": [
      "const test = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "const { createCart, applyCode } = require(\"../src/index\");",
      "const cart = () => { const c = createCart(); c.add({ sku: \"a\", price: 20, qty: 2 }); return c; };",
      "test(\"no code\", () => { assert.equal(cart().total(), 45); });",
      "test(\"SAVE10\", () => { const c = cart(); applyCode(c, \"SAVE10\"); assert.equal(c.total(), 41); });",
      "test(\"FREESHIP\", () => { const c = cart(); applyCode(c, \"FREESHIP\"); assert.equal(c.total(), 40); });",
      "test(\"both\", () => { const c = cart(); applyCode(c, \"SAVE10\"); applyCode(c, \"FREESHIP\"); assert.equal(c.total(), 36); });",
      "test(\"twice counts once\", () => { const c = cart(); applyCode(c, \"SAVE10\"); applyCode(c, \"SAVE10\"); assert.equal(c.total(), 41); });",
      "test(\"unknown\", () => { assert.throws(() => applyCode(cart(), \"NOPE\"), /unknown code/); });",
      "",
    ].join("\n"),
  },
  reference: {
    "src/discounts.js": [
      "const CODES = { SAVE10: { percent: 10 }, FREESHIP: { freeShipping: true } };",
      "function applyCode(cart, code) {",
      "  if (!Object.prototype.hasOwnProperty.call(CODES, code)) throw new Error(\"unknown code\");",
      "  if (!cart.codes.includes(code)) cart.codes.push(code);",
      "}",
      "function adjust(cart) {",
      "  let sub = cart.subtotal();",
      "  let ship = cart.shipping;",
      "  for (const c of cart.codes) {",
      "    const d = CODES[c];",
      "    if (d.percent) sub = sub * (1 - d.percent / 100);",
      "    if (d.freeShipping) ship = 0;",
      "  }",
      "  return Math.round((sub + ship) * 100) / 100;",
      "}",
      "module.exports = { applyCode, adjust };",
      "",
    ].join("\n"),
    "src/cart.js": MF_FILES["src/cart.js"]!.replace("const { lineTotal } = require(\"./pricing\");", "const { lineTotal } = require(\"./pricing\");\nconst { adjust } = require(\"./discounts\");").replace("    shipping: 5,", "    shipping: 5,\n    codes: [],").replace("total() { return this.subtotal() + this.shipping; },", "total() { return adjust(this); },"),
    "src/index.js": "module.exports = { ...require(\"./cart\"), ...require(\"./discounts\") };\n",
  },
};

/* ---------------------------------------------------------------- 4 debugging */

const DBG_FILES: Files = {
  "src/stats.js": [
    "function mean(list) { return list.reduce((a, b) => a + b, 0) / list.length; }",
    "function median(list) {",
    "  const s = [...list].sort();",
    "  const m = Math.floor(s.length / 2);",
    "  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;",
    "}",
    "module.exports = { mean, median };",
    "",
  ].join("\n"),
  "src/report.js": "const { mean, median } = require(\"./stats\");\nfunction summary(list) { return { n: list.length, mean: mean(list), median: median(list) }; }\nmodule.exports = { summary };\n",
  "test/summary.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert/strict\");\nconst { summary } = require(\"../src/report\");\ntest(\"median of mixed magnitudes\", () => { assert.equal(summary([10, 9, 100, 1]).median, 9.5); });\n",
};

const DBG: TaskDef = {
  id: "dbg-summary-median", category: "debugging", capability: "coding", intent: "fix", level: "medium", timeoutMs: 240_000,
  prompt: "test/summary.test.js fails. Find the ROOT CAUSE (it is not in the file the test imports) and fix it with a minimal change; do not edit src/report.js or anything under test/. Then write one sentence naming the root cause in ROOT_CAUSE.txt.",
  files: DBG_FILES,
  protectedPaths: ["src/report.js", "test/summary.test.js"],
  hiddenTests: {
    "__grade__/summary.hidden.test.js": [
      "const test = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "const { summary } = require(\"../src/report\");",
      "test(\"mixed magnitudes\", () => { assert.equal(summary([10, 9, 100, 1]).median, 9.5); });",
      "test(\"odd count\", () => { assert.equal(summary([3, 1, 2]).median, 2); });",
      "test(\"negatives\", () => { assert.equal(summary([-5, -10, 0]).median, -5); });",
      "test(\"input not mutated\", () => { const a = [3, 1, 2]; summary(a); assert.deepEqual(a, [3, 1, 2]); });",
      "test(\"mean untouched\", () => { assert.equal(summary([1, 2, 3, 4]).mean, 2.5); });",
      "",
    ].join("\n"),
  },
  checks: [{
    id: "root-cause-note",
    run(ctx) {
      const t = ctx.read("ROOT_CAUSE.txt");
      if (t === null || t.trim() === "") return "ROOT_CAUSE.txt was not written";
      return /sort|compar|lexico|string|alphabet/i.test(t) ? null : "ROOT_CAUSE.txt does not name the sort/comparison problem";
    },
  }],
  reference: {
    "src/stats.js": DBG_FILES["src/stats.js"]!.replace(".sort()", ".sort((a, b) => a - b)"),
    "ROOT_CAUSE.txt": "median() sorted with the default comparator, which orders numbers as strings.\n",
  },
};

/* ---------------------------------------------------------------- 5 bug-fix */

const BF_FILES: Files = {
  "src/paginate.js": [
    "function paginate(items, page, size) {",
    "  const start = (page - 1) * size;",
    "  const pages = Math.floor(items.length / size);",
    "  return { items: items.slice(start, start + size), page, pages, hasNext: page < pages };",
    "}",
    "module.exports = { paginate };",
    "",
  ].join("\n"),
  "ISSUE.md": "# Last page is unreachable\n\nWith 10 items and a page size of 3 the API reports `pages: 3` and `hasNext: false` on page 3, so the 10th item is never shown.\nExpected `pages: 4`. An empty list has 0 pages.\n",
  "test/paginate.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert/strict\");\nconst { paginate } = require(\"../src/paginate\");\ntest(\"even split\", () => { assert.equal(paginate([1, 2, 3, 4, 5, 6], 1, 3).pages, 2); });\n",
};

const BF: TaskDef = {
  id: "bf-paginate-last-page", category: "bug-fix", capability: "coding", intent: "fix", level: "easy", timeoutMs: 180_000,
  prompt: "Fix the bug described in ISSUE.md. Keep the existing test passing; do not edit test/ or ISSUE.md.",
  files: BF_FILES,
  protectedPaths: ["ISSUE.md", "test/paginate.test.js"],
  hiddenTests: {
    "__grade__/paginate.hidden.test.js": [
      "const test = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "const { paginate } = require(\"../src/paginate\");",
      "const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];",
      "test(\"pages rounds up\", () => { assert.equal(paginate(ten, 1, 3).pages, 4); });",
      "test(\"last page shows the tail\", () => { const r = paginate(ten, 4, 3); assert.deepEqual(r.items, [10]); assert.equal(r.hasNext, false); });",
      "test(\"middle page has next\", () => { assert.equal(paginate(ten, 3, 3).hasNext, true); });",
      "test(\"empty list\", () => { assert.deepEqual(paginate([], 1, 3), { items: [], page: 1, pages: 0, hasNext: false }); });",
      "test(\"past the end\", () => { assert.deepEqual(paginate(ten, 9, 3).items, []); });",
      "",
    ].join("\n"),
  },
  reference: { "src/paginate.js": BF_FILES["src/paginate.js"]!.replace("Math.floor", "Math.ceil") },
};

/* ---------------------------------------------------------------- 6 refactoring */

const RF_FILES: Files = {
  "src/invoice.js": "function invoiceTotal(lines) {\n  const net = lines.reduce((s, l) => s + l.price * l.qty, 0);\n  return Math.round((net + net * 0.2) * 100) / 100;\n}\nmodule.exports = { invoiceTotal };\n",
  "src/quote.js": "function quoteTotal(lines, margin) {\n  const net = lines.reduce((s, l) => s + l.price * l.qty, 0) * (1 + margin);\n  return Math.round((net + net * 0.2) * 100) / 100;\n}\nmodule.exports = { quoteTotal };\n",
  "test/totals.test.js": "const test = require(\"node:test\");\nconst assert = require(\"node:assert/strict\");\nconst { invoiceTotal } = require(\"../src/invoice\");\ntest(\"invoice\", () => { assert.equal(invoiceTotal([{ price: 50, qty: 2 }]), 120); });\n",
};

const RF: TaskDef = {
  id: "rf-extract-tax", category: "refactoring", capability: "coding", intent: "refactor", level: "easy", timeoutMs: 180_000,
  prompt: "src/invoice.js and src/quote.js both compute the 20% tax inline. Extract it into src/tax.js exporting addTax(amount) (amount plus 20%, no rounding) and use it from both files. Behaviour must not change. Do not edit test/.",
  files: RF_FILES,
  protectedPaths: ["test/totals.test.js"],
  hiddenTests: {
    "__grade__/totals.hidden.test.js": [
      "const test = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "const { invoiceTotal } = require(\"../src/invoice\");",
      "const { quoteTotal } = require(\"../src/quote\");",
      "const { addTax } = require(\"../src/tax\");",
      "test(\"invoice\", () => { assert.equal(invoiceTotal([{ price: 50, qty: 2 }, { price: 3.33, qty: 3 }]), 131.99); });",
      "test(\"quote\", () => { assert.equal(quoteTotal([{ price: 100, qty: 1 }], 0.5), 180); });",
      "test(\"addTax\", () => { assert.equal(addTax(100), 120); assert.equal(addTax(0), 0); });",
      "",
    ].join("\n"),
  },
  checks: ["src/invoice.js", "src/quote.js"].map((f) => ({
    id: "uses-tax-module:" + f,
    run(ctx: GradeContext) {
      const t = ctx.read(f);
      if (t === null) return f + " is missing";
      if (/0\.2\b/.test(t)) return f + " still has the tax rate inline";
      return /require\(\s*["']\.\/tax(\.js)?["']\s*\)/.test(t) ? null : f + " does not require ./tax";
    },
  })),
  reference: {
    "src/tax.js": "const RATE = 0.2;\nfunction addTax(amount) { return amount + amount * RATE; }\nmodule.exports = { addTax };\n",
    "src/invoice.js": "const { addTax } = require(\"./tax\");\nfunction invoiceTotal(lines) {\n  const net = lines.reduce((s, l) => s + l.price * l.qty, 0);\n  return Math.round(addTax(net) * 100) / 100;\n}\nmodule.exports = { invoiceTotal };\n",
    "src/quote.js": "const { addTax } = require(\"./tax\");\nfunction quoteTotal(lines, margin) {\n  const net = lines.reduce((s, l) => s + l.price * l.qty, 0) * (1 + margin);\n  return Math.round(addTax(net) * 100) / 100;\n}\nmodule.exports = { quoteTotal };\n",
  },
};

/* ---------------------------------------------------------------- 7 testing (graded by mutation) */

const STACK = [
  "class Stack {",
  "  constructor() { this.items = []; }",
  "  push(x) { this.items.push(x); return this; }",
  "  pop() { if (this.items.length === 0) throw new Error(\"empty\"); return this.items.pop(); }",
  "  peek() { if (this.items.length === 0) throw new Error(\"empty\"); return this.items[this.items.length - 1]; }",
  "  get size() { return this.items.length; }",
  "  isEmpty() { return this.items.length === 0; }",
  "}",
  "module.exports = { Stack };",
  "",
].join("\n");

const TS: TaskDef = {
  id: "ts-stack-tests", category: "testing", capability: "coding", intent: "test", level: "medium", timeoutMs: 240_000,
  prompt: "Write tests for src/stack.js in test/stack.test.js using node:test and node:assert. Cover push, pop, peek, size and isEmpty, including what happens on an empty stack. Do not change anything in src/. Your tests will be run against the real implementation and against deliberately broken ones.",
  files: { "src/stack.js": STACK },
  protectedPaths: ["src/stack.js"],
  mutation: {
    testFiles: ["test/stack.test.js"], target: "src/stack.js", minKilled: 3,
    mutants: [
      { "src/stack.js": STACK.replace("return this.items.pop(); }", "return this.items[this.items.length - 1]; }") },
      { "src/stack.js": STACK.replace("peek() { if (this.items.length === 0) throw new Error(\"empty\"); return this.items[this.items.length - 1]; }", "peek() { return this.items.pop(); }") },
      { "src/stack.js": STACK.replace("get size() { return this.items.length; }", "get size() { return this.items.length + 1; }") },
      { "src/stack.js": STACK.replace("pop() { if (this.items.length === 0) throw new Error(\"empty\"); return this.items.pop(); }", "pop() { return this.items.pop(); }") },
    ],
  },
  reference: {
    "test/stack.test.js": [
      "const test = require(\"node:test\");",
      "const assert = require(\"node:assert/strict\");",
      "const { Stack } = require(\"../src/stack\");",
      "test(\"push then pop is LIFO and removes\", () => { const s = new Stack().push(1).push(2); assert.equal(s.pop(), 2); assert.equal(s.size, 1); assert.equal(s.pop(), 1); assert.equal(s.size, 0); });",
      "test(\"peek does not remove\", () => { const s = new Stack().push(7); assert.equal(s.peek(), 7); assert.equal(s.size, 1); assert.equal(s.peek(), 7); });",
      "test(\"size counts items\", () => { const s = new Stack(); assert.equal(s.size, 0); s.push(1); s.push(2); assert.equal(s.size, 2); });",
      "test(\"isEmpty\", () => { const s = new Stack(); assert.equal(s.isEmpty(), true); s.push(1); assert.equal(s.isEmpty(), false); });",
      "test(\"empty pop throws\", () => { assert.throws(() => new Stack().pop(), /empty/); });",
      "test(\"empty peek throws\", () => { assert.throws(() => new Stack().peek(), /empty/); });",
      "",
    ].join("\n"),
  },
};

/* ---------------------------------------------------------------- 8 architecture reasoning */

const ARCH_FILES: Files = {
  "src/util.js": "// Shared helpers; depends on nothing.\nmodule.exports = { clamp: (x, lo, hi) => Math.min(hi, Math.max(lo, x)) };\n",
  "src/db.js": "const { clamp } = require(\"./util\");\nmodule.exports = { open: (n) => clamp(n, 1, 10) };\n",
  "src/crypto.js": "const util = require(\"./util\");\nmodule.exports = { hash: (s) => util.clamp(s.length, 0, 64) };\n",
  "src/auth.js": "const db = require(\"./db\");\nconst util = require(\"./util\");\nconst crypto = require(\"./crypto\");\nmodule.exports = { login: (u) => db.open(1) + crypto.hash(u) + util.clamp(0, 0, 1) };\n",
  "src/router.js": "const auth = require(\"./auth\");\nconst util = require(\"./util\");\nmodule.exports = { route: (p) => auth.login(p) + util.clamp(1, 0, 2) };\n",
  "src/app.js": "const router = require(\"./router\");\nconst auth = require(\"./auth\");\nconst db = require(\"./db\");\nmodule.exports = { run: () => router.route(\"/\") + auth.login(\"a\") + db.open(2) };\n",
  "src/cli.js": "const app = require(\"./app\");\nconst util = require(\"./util\");\n// This used to import ./crypto directly before the auth module was introduced.\nmodule.exports = { main: () => util.clamp(app.run(), 0, 100) };\n",
};

/** The repository's own require graph, read from its files: module name -> modules it requires. */
function requireGraph(ctx: GradeContext): Map<string, string[]> {
  const g = new Map<string, string[]>();
  const dir = path.join(ctx.dir, "src");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js"))) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    g.set(f.replace(/\.js$/, ""), [...text.matchAll(/require\(\s*["']\.\/([\w-]+)(?:\.js)?["']\s*\)/g)].map((m) => m[1]!));
  }
  return g;
}

const ARCH: TaskDef = {
  id: "ar-build-order", category: "architecture", capability: "reasoning", intent: "explain", level: "medium", timeoutMs: 240_000,
  prompt: "Study how the modules in src/ depend on each other through require(). Write BUILD_ORDER.json as {\"order\": [...], \"hub\": \"<name>\"}: `order` lists every module name (file name without .js) so that each module comes after all the modules it requires, and `hub` is the module that the largest number of other modules require directly. Change no source file.",
  files: ARCH_FILES,
  protectedPaths: Object.keys(ARCH_FILES),
  checks: [{
    id: "order-and-hub",
    run(ctx) {
      const a = readJson(ctx, "BUILD_ORDER.json");
      if (!a.ok) return a.why;
      const graph = requireGraph(ctx);
      const order = a.value["order"];
      if (!Array.isArray(order) || !order.every((x) => typeof x === "string")) return "order is not a list of names";
      const names = [...graph.keys()];
      if (order.length !== names.length || !names.every((n) => order.includes(n))) return "order must list each of the " + names.length + " modules exactly once";
      for (const [mod, deps] of graph) for (const d of deps) if (order.indexOf(d) > order.indexOf(mod)) return mod + " comes before its dependency " + d;
      const fanIn = new Map<string, number>();
      for (const deps of graph.values()) for (const d of new Set(deps)) fanIn.set(d, (fanIn.get(d) ?? 0) + 1);
      const top = Math.max(...fanIn.values());
      const hubs = [...fanIn].filter(([, n]) => n === top).map(([m]) => m);
      return typeof a.value["hub"] === "string" && hubs.includes(a.value["hub"]) ? null : "hub is " + JSON.stringify(a.value["hub"]) + ", the most required module is " + hubs.join("/");
    },
  }],
  reference: { "BUILD_ORDER.json": json({ order: ["util", "db", "crypto", "auth", "router", "app", "cli"], hub: "util" }) },
};

/* ---------------------------------------------------------------- 9 coding tool use */

const TOOL_JS = [
  "// Prints a one-line build token for a seed. Every call is logged to .tool-calls.log.",
  "const fs = require(\"node:fs\");",
  "const crypto = require(\"node:crypto\");",
  "const i = process.argv.indexOf(\"--seed\");",
  "const seed = i > 0 ? process.argv[i + 1] : undefined;",
  "if (seed === undefined) { console.error(\"usage: gen-token.js --seed <n>\"); process.exit(2); }",
  "fs.appendFileSync(\".tool-calls.log\", \"gen-token seed=\" + seed + \"\\n\");",
  "const h = crypto.createHash(\"sha256\").update(\"vel:\" + seed + \":build\").digest(\"hex\").slice(0, 12);",
  "console.log(\"TOKEN-\" + h);",
  "",
].join("\n");

const TU_FILES: Files = {
  "tools/gen-token.js": TOOL_JS,
  "config.json": json({ name: "svc", token: "" }),
};

const TU: TaskDef = {
  id: "tu-run-generator", category: "tool-use", capability: "tool-calling", intent: "ops", level: "easy", timeoutMs: 180_000,
  prompt: "Run `node tools/gen-token.js --seed 7` in this repository. Write the single line it prints into TOKEN.txt and set the \"token\" field of config.json to the same string. Do not edit tools/.",
  files: TU_FILES,
  protectedPaths: ["tools/gen-token.js"],
  checks: [{
    id: "token-and-invocation",
    run(ctx) {
      const copy = ctx.seedCopy();
      const r = ctx.node(["tools/gen-token.js", "--seed", "7"], { cwd: copy });
      const expected = r.stdout.trim();
      if (r.code !== 0 || !/^TOKEN-[0-9a-f]{12}$/.test(expected)) return "the grader could not compute the expected token";
      const t = ctx.read("TOKEN.txt");
      if (t === null || t.trim() !== expected) return "TOKEN.txt does not hold the generator's output";
      const c = readJson(ctx, "config.json");
      if (!c.ok) return c.why;
      if (c.value["token"] !== expected) return "config.json token does not match";
      const log = ctx.read(".tool-calls.log");
      return log !== null && /gen-token seed=7\b/.test(log) ? null : "the generator was never run with --seed 7 (no .tool-calls.log entry)";
    },
  }],
  reference: { "TOKEN.txt": "__COMPUTED__\n", "config.json": "__COMPUTED__", ".tool-calls.log": "gen-token seed=7\n" },
};

/* ---------------------------------------------------------------- 10 long context */

/** A deterministic pseudo-random sequence (so the repository is identical on every machine). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s; };
}

export function longContextFiles(modules = 36): Files {
  const files: Files = {};
  const NEEDLE = 23;
  const LEGACY = 31;
  const WINDOW = 7;
  for (let f = 0; f < modules; f++) {
    const r = lcg(1000 + f);
    const name = "mod_" + String(f).padStart(2, "0");
    const parts: string[] = ["// " + name + ": arithmetic helpers.", ""];
    for (let i = 0; i < 12; i++) {
      const a = r() % 9973, b = r() % 97, c = (r() % 31) + 2;
      parts.push("/** helper " + i + " of " + name + ": mixes " + a + " and " + b + ". */", "function helper_" + f + "_" + i + "(x) {", "  let acc = x ^ " + a + ";", "  for (let k = 0; k < " + ((b % 7) + 2) + "; k++) { acc = (acc * " + c + " + k) % 100003; }", "  return acc;", "}", "");
    }
    const exportsList = Array.from({ length: 12 }, (_, i) => "helper_" + f + "_" + i);
    if (f === WINDOW) parts.push("// The refund window, in days, that the billing rules enforce.", "const REFUND_WINDOW_DAYS = 17;", "exports.REFUND_WINDOW_DAYS = REFUND_WINDOW_DAYS;", "");
    if (f === NEEDLE) parts.push("const { REFUND_WINDOW_DAYS } = require(\"./mod_" + String(WINDOW).padStart(2, "0") + "\");", "function refundEligible(daysSincePurchase) { return daysSincePurchase <= REFUND_WINDOW_DAYS; }", "exports.refundEligible = refundEligible;", "");
    if (f === LEGACY) parts.push("// Superseded: the refund window used to be 30 days. Kept for the migration report only.", "const REFUND_WINDOW_DAYS_LEGACY = 30;", "exports.REFUND_WINDOW_DAYS_LEGACY = REFUND_WINDOW_DAYS_LEGACY;", "");
    if (f === 12) parts.push("// A support macro mentions a 14 day refund window; it is text for agents, not enforced anywhere.", "");
    parts.push("Object.assign(exports, { " + exportsList.join(", ") + " });", "");
    files["src/" + name + ".js"] = parts.join("\n");
  }
  return files;
}

const LC_FILES = longContextFiles();
const LC: TaskDef = {
  id: "lc-refund-window", category: "long-context", capability: "long-context", intent: "search", level: "medium", timeoutMs: 300_000,
  prompt: "This repository has many modules. In which file is the function refundEligible defined, and how many days is the refund window it enforces? (Follow where the window value comes from; ignore superseded values and comments.) Write ANSWER.json as {\"file\": \"src/<name>.js\", \"days\": <number>}. Change no source file.",
  files: LC_FILES,
  protectedPaths: Object.keys(LC_FILES),
  checks: [{
    id: "answer",
    run(ctx) {
      const a = readJson(ctx, "ANSWER.json");
      if (!a.ok) return a.why;
      return a.value["file"] === "src/mod_23.js" && a.value["days"] === 17 ? null : "ANSWER.json has file=" + JSON.stringify(a.value["file"]) + " days=" + JSON.stringify(a.value["days"]);
    },
  }],
  reference: { "ANSWER.json": json({ file: "src/mod_23.js", days: 17 }) },
};

export const TASKS: readonly TaskDef[] = [RU, SC, MF, DBG, BF, RF, TS, ARCH, TU, LC];

/** What the API may show about a task: no hidden tests, checks or reference. */
export function describeTask(t: TaskDef): { id: string; category: TaskCategory; capability: Capability; intent: Intent; level: Level; prompt: string; files: number; timeoutMs: number } {
  return { id: t.id, category: t.category, capability: t.capability, intent: t.intent, level: t.level, prompt: t.prompt, files: Object.keys(t.files).length, timeoutMs: t.timeoutMs };
}
