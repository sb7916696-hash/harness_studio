/**
 * Public benchmark sources with a machine-readable form. Only sources seen answering are listed; each has its
 * own metric and slice, and they fail independently (the store keeps every other source's data).
 *
 * lmarena        LMArena text leaderboard, Hugging Face datasets-server /filter (config text, split latest, category overall). Elo-style `rating`.
 * aider          Aider polyglot coding leaderboard, aider/website/_data/polyglot_leaderboard.yml in the Aider-AI/aider repo. `pass_rate_2` (% of 225 exercises).
 * swe-bench      SWE-bench "Verified" board from the official swe-bench.github.io repo, rows of the uniform mini-SWE-agent scaffold. `resolved` (%).
 * epoch-eci      Epoch AI Capabilities Index, https://epoch.ai/data/eci_scores.csv (CC BY 4.0). `eci`.
 * livebench      LiveBench coding categories, newest public/table_*.csv in LiveBench/livebench.github.io. Mean of code_generation and code_completion (%).
 *
 * Added in Phase 7 (each carries `meta`: benchmark name/version, capability, evidence status and quality; see records.ts). They feed the
 * PER-CAPABILITY scores only (`meta.overall: false`), so they never move the overall score or its thresholds (LEVEL_TABLE in router/levels.ts).
 *
 * livebench-reasoning   LiveBench Reasoning category (zebra_puzzle, spatial, logic_with_navigation, theory_of_mind), from the same table file.
 * bfcl                  Berkeley Function Calling Leaderboard V4, https://gorilla.cs.berkeley.edu/data_overall.csv: Overall Acc (tool calling).
 * bfcl-websearch        the same file, Web Search Acc (agentic web research with function calls).
 * terminal-bench        Terminal-Bench leaderboard page https://www.tbench.ai/leaderboard (rows are in the page's own data payload; no API exists).
 * browsergym-webarena / browsergym-workarena-l1
 *                       ServiceNow BrowserGym leaderboard, results/<agent>/<benchmark>.json in the public Hugging Face Space.
 * openrouter-aa-*       Artificial Analysis indices (intelligence, coding, agentic) as relayed by OpenRouter's documented, public
 *                       GET https://openrouter.ai/api/v1/models (`benchmarks.artificial_analysis`). A relay, so REPORTED, not VERIFIED.
 * openrouter-context    the same endpoint's `context_length`: a DECLARED window, not retrieval quality.
 *
 * NOT ingested on purpose (NOT_INGESTED below): Artificial Analysis' own API (needs a key), OpenRouter rankings (token share is popularity).
 */
import { parseCsv, parseYamlRecords } from "./parse.js";
import type { BenchmarkEntry, BenchmarkSource, BenchmarkSourceMeta, FetchLike, SourceKind } from "./types.js";

export interface SourceCtx {
  fetch: FetchLike;
  now: number;
  /** Aborted at the refresh's total deadline or when this source's own budget runs out. */
  signal: AbortSignal;
  /** Cap on one request. */
  requestTimeoutMs: number;
}

export interface SourceDef {
  id: string;
  kind: SourceKind;
  /** Short human label for the UI. */
  label: string;
  /** Provenance: what the numbers are and how far to trust them (records.ts turns it into the evidence status). */
  meta: BenchmarkSourceMeta;
  fetch: (ctx: SourceCtx) => Promise<BenchmarkSource>;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const numStr = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** Rejects when `signal` aborts, even if the underlying promise ignores it. */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("no reply in time"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("no reply in time"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

type Reply = Awaited<ReturnType<FetchLike>>;

async function request<T>(ctx: SourceCtx, url: string, read: (res: Reply) => Promise<T>): Promise<T> {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.requestTimeoutMs)]);
  return raceAbort((async () => {
    const res = await ctx.fetch(url, { signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return read(res);
  })(), signal);
}
const getJson = (ctx: SourceCtx, url: string) => request(ctx, url, (r) => r.json());
const getText = (ctx: SourceCtx, url: string) => request(ctx, url, (r) => r.text());

/**
 * Several sources read one document (LiveBench's table, OpenRouter's model list): fetched once per refresh. Keyed by the fetch
 * function that is in use, so a test's fake and the real one never share; a failed load is not kept.
 */
const memo = new WeakMap<object, Map<string, { at: number; p: Promise<unknown> }>>();
const MEMO_MS = 120_000;
function shared<T>(ctx: SourceCtx, key: string, load: () => Promise<T>): Promise<T> {
  let m = memo.get(ctx.fetch);
  if (m === undefined) { m = new Map(); memo.set(ctx.fetch, m); }
  const hit = m.get(key);
  if (hit !== undefined && Date.now() - hit.at < MEMO_MS) return hit.p as Promise<T>;
  const p = load();
  m.set(key, { at: Date.now(), p });
  p.catch(() => { if (m!.get(key)?.p === p) m!.delete(key); });
  return p;
}

/** One entry per exact name, keeping the best rating (a model listed under several runs or formats). */
function bestPerName(entries: BenchmarkEntry[]): BenchmarkEntry[] {
  const by = new Map<string, BenchmarkEntry>();
  for (const e of entries) {
    const k = e.name.toLowerCase();
    const old = by.get(k);
    if (old === undefined || e.rating > old.rating) by.set(k, e);
  }
  return [...by.values()];
}

const maxDate = (dates: Array<string | undefined>): string | undefined => dates.filter((d): d is string => typeof d === "string" && d !== "").sort().at(-1);
const withDate = (d: string | undefined): { publishedAt?: string } => (d !== undefined ? { publishedAt: d } : {});

/* ---------------------------------------------------------------- lmarena */

const PAGE = 100;
const MAX_PAGES = 12;
const LMARENA_BASE = "https://datasets-server.huggingface.co/filter";
const LMARENA_DATASET = "lmarena-ai/leaderboard-dataset";

export function lmarenaUrl(offset: number): string {
  const u = new URL(LMARENA_BASE);
  u.searchParams.set("dataset", LMARENA_DATASET);
  u.searchParams.set("config", "text");
  u.searchParams.set("split", "latest");
  u.searchParams.set("where", "\"category\"='overall'");
  u.searchParams.set("offset", String(offset));
  u.searchParams.set("length", String(PAGE));
  return u.toString();
}

/** The whole LMArena text/overall table; throws (so the old cache stays) if any page fails. */
export async function fetchLmarena(ctx: SourceCtx): Promise<BenchmarkSource> {
  const entries: BenchmarkEntry[] = [];
  let publishedAt: string | undefined;
  let total = Infinity;
  for (let page = 0; page < MAX_PAGES && entries.length < total; page++) {
    const body = (await getJson(ctx, lmarenaUrl(page * PAGE))) as { rows?: unknown; num_rows_total?: unknown };
    if (!Array.isArray(body.rows)) throw new Error("unexpected response shape (no rows)");
    if (typeof body.num_rows_total === "number") total = body.num_rows_total;
    if (body.rows.length === 0) break;
    for (const item of body.rows as Array<{ row?: Record<string, unknown> }>) {
      const row = item.row ?? {};
      const name = row["model_name"];
      const rating = num(row["rating"]);
      if (typeof name !== "string" || name === "" || rating === undefined) continue;
      if (row["category"] !== undefined && row["category"] !== "overall") continue;
      const date = row["leaderboard_publish_date"];
      if (typeof date === "string" && (publishedAt === undefined || date > publishedAt)) publishedAt = date;
      const org = row["organization"];
      const lo = num(row["rating_lower"]);
      const hi = num(row["rating_upper"]);
      const votes = num(row["vote_count"]);
      const rank = num(row["rank"]);
      entries.push({
        name,
        ...(typeof org === "string" ? { organization: org } : {}),
        rating,
        ...(lo !== undefined ? { ratingLower: lo } : {}),
        ...(hi !== undefined ? { ratingUpper: hi } : {}),
        ...(votes !== undefined ? { votes } : {}),
        ...(rank !== undefined ? { rank } : {}),
      });
    }
  }
  if (entries.length === 0) throw new Error("no rows returned");
  return {
    id: "lmarena",
    sourceUrl: lmarenaUrl(0),
    datasetUrl: "https://huggingface.co/datasets/" + LMARENA_DATASET,
    retrievedAt: ctx.now,
    ...withDate(publishedAt),
    metric: "rating",
    fields: ["model_name", "organization", "rating", "rating_lower", "rating_upper", "vote_count", "rank", "leaderboard_publish_date"],
    slice: "config=text split=latest category=overall",
    kind: "general",
    entries,
  };
}

/* ------------------------------------------------------------------ aider */

export const AIDER_URL = "https://raw.githubusercontent.com/Aider-AI/aider/main/aider/website/_data/polyglot_leaderboard.yml";

export async function fetchAider(ctx: SourceCtx): Promise<BenchmarkSource> {
  const recs = parseYamlRecords(await getText(ctx, AIDER_URL));
  const entries: BenchmarkEntry[] = [];
  const dates: string[] = [];
  for (const r of recs) {
    const name = r["model"];
    const rating = r["pass_rate_2"];
    if (typeof name !== "string" || name === "" || typeof rating !== "number") continue;
    if (name.includes(" + ")) continue; // architect/editor pairs are two models, not one
    if (typeof r["date"] === "string") dates.push(r["date"]);
    const n = r["test_cases"];
    const d = r["date"];
    entries.push({ name, rating, ...(typeof n === "number" ? { votes: n } : {}), ...(typeof d === "string" ? { detail: { publishedAt: d } } : {}) });
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no rows parsed");
  return {
    id: "aider",
    sourceUrl: AIDER_URL,
    datasetUrl: "https://aider.chat/docs/leaderboards/",
    retrievedAt: ctx.now,
    ...withDate(maxDate(dates)),
    metric: "pass_rate_2 (% of 225 polyglot exercises solved within two attempts)",
    fields: ["model", "pass_rate_2", "test_cases", "date"],
    slice: "polyglot_leaderboard.yml, best run per model name",
    kind: "coding",
    entries: best,
  };
}

/* -------------------------------------------------------------- swe-bench */

export const SWEBENCH_URL = "https://raw.githubusercontent.com/SWE-bench/swe-bench.github.io/master/data/leaderboards.json";
const SWE_AGENT = "mini-SWE-agent";

export async function fetchSweBench(ctx: SourceCtx): Promise<BenchmarkSource> {
  const body = (await getJson(ctx, SWEBENCH_URL)) as { leaderboards?: Array<{ name?: unknown; results?: unknown }> };
  const board = Array.isArray(body.leaderboards) ? body.leaderboards.find((b) => b.name === "Verified") : undefined;
  if (board === undefined || !Array.isArray(board.results)) throw new Error("unexpected response shape (no Verified board)");
  const entries: BenchmarkEntry[] = [];
  const dates: string[] = [];
  for (const r of board.results as Array<Record<string, unknown>>) {
    if (r["agent"] !== SWE_AGENT) continue; // one scaffold for every model, so the rows are comparable
    const resolved = num(r["resolved"]);
    const tags = Array.isArray(r["tags"]) ? (r["tags"] as unknown[]) : [];
    const tag = tags.find((t): t is string => typeof t === "string" && t.startsWith("Model: "));
    const name = tag !== undefined ? tag.slice("Model: ".length).trim() : r["model_display"];
    if (typeof name !== "string" || name === "" || resolved === undefined) continue;
    if (typeof r["date"] === "string") dates.push(r["date"]);
    const org = r["model_org"];
    const d = r["date"];
    entries.push({ name, ...(typeof org === "string" ? { organization: org } : {}), rating: resolved, ...(typeof d === "string" ? { detail: { publishedAt: d, evaluationConfig: "agent=" + SWE_AGENT } } : {}) });
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no " + SWE_AGENT + " rows on the Verified board");
  return {
    id: "swe-bench",
    sourceUrl: SWEBENCH_URL,
    datasetUrl: "https://www.swebench.com/",
    retrievedAt: ctx.now,
    ...withDate(maxDate(dates)),
    metric: "resolved (% of 500 SWE-bench Verified issues)",
    fields: ["agent", "tags[Model:]", "model_display", "resolved", "date", "model_org"],
    slice: "leaderboard=Verified agent=" + SWE_AGENT + ", best run per model",
    kind: "coding",
    entries: best,
  };
}

/* -------------------------------------------------------------- epoch-eci */

export const EPOCH_ECI_URL = "https://epoch.ai/data/eci_scores.csv";

export async function fetchEpochEci(ctx: SourceCtx): Promise<BenchmarkSource> {
  const rows = parseCsv(await getText(ctx, EPOCH_ECI_URL));
  const entries: BenchmarkEntry[] = [];
  const dates: string[] = [];
  for (const r of rows) {
    const name = r["Model"];
    const rating = numStr(r["eci"]);
    if (name === undefined || name === "" || rating === undefined) continue;
    const lo = numStr(r["eci_ci_low"]);
    const hi = numStr(r["eci_ci_high"]);
    if (r["date"] !== undefined) dates.push(r["date"]);
    entries.push({ name, ...(r["Organization"] ? { organization: r["Organization"] } : {}), rating, ...(lo !== undefined ? { ratingLower: lo } : {}), ...(hi !== undefined ? { ratingUpper: hi } : {}), ...(r["date"] ? { detail: { publishedAt: r["date"] } } : {}) });
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no rows parsed");
  return {
    id: "epoch-eci",
    sourceUrl: EPOCH_ECI_URL,
    datasetUrl: "https://epoch.ai/benchmarks/eci",
    retrievedAt: ctx.now,
    ...withDate(maxDate(dates)),
    metric: "eci (Epoch Capabilities Index)",
    fields: ["Model", "Organization", "eci", "eci_ci_low", "eci_ci_high", "date"],
    slice: "eci_scores.csv (aggregate over many benchmarks)",
    kind: "general",
    entries: best,
  };
}

/* -------------------------------------------------------------- livebench */

const LIVEBENCH_REPO = "LiveBench/livebench.github.io";
const LIVEBENCH_LIST = "https://api.github.com/repos/" + LIVEBENCH_REPO + "/contents/public";
const LIVEBENCH_RAW = "https://raw.githubusercontent.com/" + LIVEBENCH_REPO + "/main/public/";
/** Used only when the directory listing is unreachable; a file seen answering. */
const LIVEBENCH_FALLBACK = "table_2026_06_25.csv";
const LIVEBENCH_CODING = [["code_generation", "LCB_generation"], ["code_completion", "coding_completion"]] as const;
/** LiveBench's own Reasoning category (public/categories_<date>.json); used when that file cannot be read. */
const LIVEBENCH_REASONING = ["zebra_puzzle", "spatial", "logic_with_navigation", "theory_of_mind"];

const EFFORT_MARK = /-(thinking|base|auto|minimal|low|medium|high|xhigh)(?=-|$)/;

/** "claude-opus-4-5-20251101-thinking-64k-high-effort" becomes "claude-opus-4-5-20251101 (thinking-64k-high-effort)": the matcher averages effort variants. */
export function livebenchName(raw: string): string {
  const m = EFFORT_MARK.exec(raw);
  if (m === null || m.index === 0) return raw;
  return raw.slice(0, m.index) + " (" + raw.slice(m.index + 1) + ")";
}

async function livebenchTable(ctx: SourceCtx): Promise<{ file: string; url: string; rows: Array<Record<string, string>> }> {
  return shared(ctx, "livebench-table", async () => {
    let file = LIVEBENCH_FALLBACK;
    try {
      const list = (await getJson(ctx, LIVEBENCH_LIST)) as Array<{ name?: unknown }>;
      const names = (Array.isArray(list) ? list : []).map((x) => x.name).filter((n): n is string => typeof n === "string" && /^table_\d{4}_\d{2}_\d{2}\.csv$/.test(n)).sort();
      if (names.length > 0) file = names.at(-1)!;
    } catch { /* the listing is a convenience; the fallback file is a real one */ }
    const url = LIVEBENCH_RAW + file;
    return { file, url, rows: parseCsv(await getText(ctx, url)) };
  });
}
const livebenchDate = (file: string): string | undefined => {
  const d = /table_(\d{4})_(\d{2})_(\d{2})\.csv/.exec(file);
  return d !== null ? d[1] + "-" + d[2] + "-" + d[3] : undefined;
};
const mean3 = (vals: number[]): number => Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1000) / 1000;

export async function fetchLivebench(ctx: SourceCtx): Promise<BenchmarkSource> {
  const { file, url, rows } = await livebenchTable(ctx);
  const entries: BenchmarkEntry[] = [];
  for (const r of rows) {
    const model = r["model"];
    if (model === undefined || model === "") continue;
    const vals = LIVEBENCH_CODING.map(([a, b]) => numStr(r[a]) ?? numStr(r[b])).filter((v): v is number => v !== undefined);
    if (vals.length === 0) continue;
    entries.push({ name: livebenchName(model), rating: mean3(vals) });
  }
  if (entries.length === 0) throw new Error("no coding rows parsed from " + file);
  return {
    id: "livebench",
    sourceUrl: url,
    datasetUrl: "https://livebench.ai/",
    retrievedAt: ctx.now,
    ...withDate(livebenchDate(file)),
    metric: "coding score (mean of code_generation and code_completion, %)",
    fields: ["model", "code_generation", "code_completion"],
    slice: file + ", Coding category",
    kind: "coding",
    entries,
  };
}

export async function fetchLivebenchReasoning(ctx: SourceCtx): Promise<BenchmarkSource> {
  const { file, url, rows } = await livebenchTable(ctx);
  const date = livebenchDate(file);
  let tasks = LIVEBENCH_REASONING;
  try {
    if (date !== undefined) {
      const cats = (await getJson(ctx, LIVEBENCH_RAW + "categories_" + date.replace(/-/g, "_") + ".json")) as Record<string, unknown>;
      const r = cats["Reasoning"];
      if (Array.isArray(r) && r.length > 0 && r.every((x) => typeof x === "string")) tasks = r as string[];
    }
  } catch { /* the category file is a convenience; the known task list is a real one */ }
  const entries: BenchmarkEntry[] = [];
  for (const r of rows) {
    const model = r["model"];
    if (model === undefined || model === "") continue;
    const vals = tasks.map((t) => numStr(r[t])).filter((v): v is number => v !== undefined);
    // A model missing some reasoning tasks is not averaged over the rest: that would compare different test sets.
    if (vals.length !== tasks.length) continue;
    entries.push({ name: livebenchName(model), rating: mean3(vals) });
  }
  if (entries.length === 0) throw new Error("no reasoning rows parsed from " + file);
  return {
    id: "livebench-reasoning",
    sourceUrl: url,
    datasetUrl: "https://livebench.ai/",
    retrievedAt: ctx.now,
    ...withDate(date),
    metric: "reasoning score (mean of " + tasks.join(", ") + ", %)",
    fields: ["model", ...tasks],
    slice: file + ", Reasoning category",
    kind: "general",
    entries,
  };
}

/* ------------------------------------------------------------------- bfcl */

export const BFCL_URL = "https://gorilla.cs.berkeley.edu/data_overall.csv";
const pct = (v: string | undefined): number | undefined => (v === undefined ? undefined : numStr(v.replace(/%$/, "").trim()));
/** "Claude-Opus-4-5-20251101 (FC)" is the model called through native function calling; "(Prompt)" through a prompt. Not a different model. */
const BFCL_MODE = /\s*\((FC|Prompt)\)\s*$/i;

async function bfclRows(ctx: SourceCtx): Promise<Array<Record<string, string>>> {
  return shared(ctx, "bfcl", async () => {
    const rows = parseCsv(await getText(ctx, BFCL_URL));
    if (rows.length === 0 || !("Overall Acc" in rows[0]!) || !("Model" in rows[0]!)) throw new Error("unexpected BFCL columns (no Overall Acc / Model)");
    return rows;
  });
}

async function fetchBfclColumn(ctx: SourceCtx, id: string, column: string, metric: string, slice: string, kind: SourceKind): Promise<BenchmarkSource> {
  const rows = await bfclRows(ctx);
  const entries: BenchmarkEntry[] = [];
  for (const r of rows) {
    const raw = r["Model"];
    const rating = pct(r[column]);
    if (raw === undefined || raw === "" || rating === undefined) continue; // "N/A": the model was not run on this part
    const mode = BFCL_MODE.exec(raw)?.[1];
    const org = r["Organization"];
    const rank = numStr(r["Rank"]);
    entries.push({ name: raw.replace(BFCL_MODE, ""), ...(org ? { organization: org } : {}), rating, ...(rank !== undefined ? { rank } : {}), ...(mode !== undefined ? { detail: { evaluationConfig: "mode=" + mode.toUpperCase() } } : {}) });
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no BFCL rows with " + column);
  return { id, sourceUrl: BFCL_URL, datasetUrl: "https://gorilla.cs.berkeley.edu/leaderboard.html", retrievedAt: ctx.now, metric, fields: ["Model", column, "Organization", "Rank"], slice, kind, entries: best };
}

export const fetchBfcl = (ctx: SourceCtx) => fetchBfclColumn(ctx, "bfcl", "Overall Acc", "Overall Acc (%) across single-turn, multi-turn, live, memory and web-search function-calling tests", "data_overall.csv, Overall Acc, best of FC/Prompt per model", "general");
export const fetchBfclWebSearch = (ctx: SourceCtx) => fetchBfclColumn(ctx, "bfcl-websearch", "Web Search Acc", "Web Search Acc (%) of the BFCL agentic web-search tests", "data_overall.csv, Web Search Acc, best of FC/Prompt per model", "general");

/* ----------------------------------------------------------- terminal-bench */

export const TERMINAL_BENCH_URL = "https://www.tbench.ai/leaderboard";

/** Reads one balanced JSON object starting at `from` (a `{`), string- and escape-aware. */
function jsonObjectAt(s: string, from: number): unknown {
  let depth = 0;
  let inStr = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (c === "\\") i++;
      else if (c === "\"") inStr = false;
    } else if (c === "\"") inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(s.slice(from, i + 1));
  }
  throw new Error("unterminated JSON object in the page data");
}

export interface TerminalBenchRow { rank: number; metadata: Record<string, unknown>; metrics: Record<string, unknown> }

/**
 * The leaderboard page is a Next.js app: its rows ride in the page's own flight payload (`self.__next_f.push([1,"..."])` strings),
 * each as {"rank":N,"metadata":{...},"metrics":{...}}. There is no API, so this reads the page it serves to every visitor and throws,
 * keeping the old data, when that shape changes.
 */
export function parseTerminalBench(html: string): { title: string; rows: TerminalBenchRow[] } {
  const chunks: string[] = [];
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { chunks.push(JSON.parse(m[1]!) as string); } catch { /* a chunk that is not a plain string */ }
  }
  const u = chunks.join("");
  if (u === "") throw new Error("unexpected page shape (no data payload)");
  const rows: TerminalBenchRow[] = [];
  for (const m of u.matchAll(/"rank":(\d+),"metadata":/g)) {
    const at = m.index + m[0].length;
    const metadata = jsonObjectAt(u, at) as Record<string, unknown>;
    const mi = u.indexOf("\"metrics\":", at);
    if (mi < 0) continue;
    const metrics = jsonObjectAt(u, u.indexOf("{", mi)) as Record<string, unknown>;
    rows.push({ rank: Number(m[1]), metadata, metrics });
  }
  const title = /"title":"(Terminal-Bench [^"]+)"/.exec(u)?.[1] ?? "Terminal-Bench";
  return { title, rows };
}

const label = (v: unknown): string | undefined => {
  const l = typeof v === "object" && v !== null ? (v as { label?: unknown }).label : undefined;
  return typeof l === "string" && l !== "" ? l : undefined;
};

export async function fetchTerminalBench(ctx: SourceCtx): Promise<BenchmarkSource> {
  const { title, rows } = parseTerminalBench(await getText(ctx, TERMINAL_BENCH_URL));
  const entries: BenchmarkEntry[] = [];
  const dates: string[] = [];
  for (const r of rows) {
    const name = label(r.metadata["model_display"]);
    const acc = num(r.metrics["accuracy"]);
    if (name === undefined || acc === undefined) continue;
    const date = typeof r.metadata["date"] === "string" ? r.metadata["date"] : undefined;
    if (date !== undefined) dates.push(date);
    const ci = num(r.metrics["accuracy_ci95_half_width"]);
    const org = label(r.metadata["model_org"]);
    const agent = label(r.metadata["agent_display"]);
    const effort = typeof r.metadata["reasoning_effort"] === "string" ? r.metadata["reasoning_effort"] : undefined;
    const trials = num(r.metrics["n_trials"]);
    entries.push({
      name, ...(org !== undefined ? { organization: org } : {}), rating: acc, rank: r.rank,
      ...(ci !== undefined ? { ratingLower: acc - ci, ratingUpper: acc + ci } : {}),
      ...(trials !== undefined ? { votes: trials } : {}),
      detail: { ...(date !== undefined ? { publishedAt: date } : {}), evaluationConfig: [agent !== undefined ? "agent=" + agent : "", effort !== undefined ? "reasoning_effort=" + effort : "", trials !== undefined ? "trials=" + trials : ""].filter((x) => x !== "").join(" ") },
    });
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no leaderboard rows in the page data (" + title + ")");
  return {
    id: "terminal-bench",
    sourceUrl: TERMINAL_BENCH_URL,
    datasetUrl: "https://www.tbench.ai/",
    retrievedAt: ctx.now,
    ...withDate(maxDate(dates)),
    metric: "accuracy (% of " + title + " tasks resolved, best agent+effort per model)",
    fields: ["metadata.model_display", "metadata.agent_display", "metadata.reasoning_effort", "metadata.date", "metrics.accuracy", "metrics.accuracy_ci95_half_width", "metrics.n_trials"],
    slice: title + ", best row per model (agent scaffolds differ between rows)",
    kind: "coding",
    entries: best,
  };
}

/* -------------------------------------------------------------- browsergym */

const BROWSERGYM_SPACE = "ServiceNow/browsergym-leaderboard";
const BROWSERGYM_API = "https://huggingface.co/api/spaces/" + BROWSERGYM_SPACE;
const BROWSERGYM_RAW = "https://huggingface.co/spaces/" + BROWSERGYM_SPACE + "/raw/main/";

async function browsergymFiles(ctx: SourceCtx): Promise<string[]> {
  return shared(ctx, "browsergym-files", async () => {
    const body = (await getJson(ctx, BROWSERGYM_API)) as { siblings?: Array<{ rfilename?: unknown }> };
    if (!Array.isArray(body.siblings)) throw new Error("unexpected response shape (no siblings)");
    return body.siblings.map((s) => s.rfilename).filter((n): n is string => typeof n === "string" && /^results\/[^/]+\/[^/]+\.json$/.test(n));
  });
}

/** "GenericAgent-Claude-3.5-Sonnet" is the AgentLab GenericAgent scaffold with the model "Claude-3.5-Sonnet". */
export function browsergymModel(agent: string): { model: string; scaffold: string } {
  const i = agent.indexOf("-");
  return i > 0 ? { scaffold: agent.slice(0, i), model: agent.slice(i + 1) } : { scaffold: "unknown", model: agent };
}

async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

async function fetchBrowsergym(ctx: SourceCtx, id: string, file: string, benchmark: string): Promise<BenchmarkSource> {
  const files = await browsergymFiles(ctx);
  const mine = files.filter((f) => f.endsWith("/" + file));
  if (mine.length === 0) throw new Error("no " + file + " results listed in the Space");
  const got = await pool(mine, 6, async (f) => {
    try { return { f, body: await getJson(ctx, BROWSERGYM_RAW + f) }; } catch { return { f, body: null as unknown }; }
  });
  if (got.every((g) => g.body === null)) throw new Error("none of the " + mine.length + " result files could be read");
  const entries: BenchmarkEntry[] = [];
  const dates: string[] = [];
  for (const g of got) {
    const rowsIn = Array.isArray(g.body) ? (g.body as Array<Record<string, unknown>>) : [];
    for (const r of rowsIn) {
      const agent = typeof r["agent_name"] === "string" ? r["agent_name"] : g.f.split("/")[1]!;
      const score = num(r["score"]);
      if (score === undefined) continue;
      const { model, scaffold } = browsergymModel(agent);
      const when = typeof r["date_time"] === "string" ? r["date_time"].slice(0, 10) : undefined;
      if (when !== undefined) dates.push(when);
      const se = num(r["std_err"]);
      const flags = ["followed_evaluation_protocol", "reproducible", "benchmark_tuned", "original_or_reproduced"].map((k) => (typeof r[k] === "string" ? k + "=" + r[k] : "")).filter((x) => x !== "").join(" ");
      entries.push({
        name: model, rating: score, ...(se !== undefined ? { ratingLower: score - se, ratingUpper: score + se } : {}),
        detail: { ...(when !== undefined ? { publishedAt: when } : {}), evaluationConfig: "scaffold=" + scaffold + (flags !== "" ? " " + flags : "") },
      });
    }
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no " + benchmark + " rows parsed");
  return {
    id, sourceUrl: BROWSERGYM_RAW + "results/<agent>/" + file, datasetUrl: "https://huggingface.co/spaces/" + BROWSERGYM_SPACE, retrievedAt: ctx.now,
    ...withDate(maxDate(dates)),
    metric: benchmark + " success rate (%)", fields: ["agent_name", "score", "std_err", "date_time", "followed_evaluation_protocol", "reproducible"],
    slice: file + " of every agent in the Space, best run per model", kind: "general", entries: best,
  };
}
export const fetchBrowsergymWebarena = (ctx: SourceCtx) => fetchBrowsergym(ctx, "browsergym-webarena", "webarena.json", "WebArena");
export const fetchBrowsergymWorkarenaL1 = (ctx: SourceCtx) => fetchBrowsergym(ctx, "browsergym-workarena-l1", "workarena-l1.json", "WorkArena-L1");

/* --------------------------------------------------------------- openrouter */

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

interface OrModel { id?: unknown; context_length?: unknown; benchmarks?: { artificial_analysis?: Record<string, unknown> } }

async function openrouterModels(ctx: SourceCtx): Promise<OrModel[]> {
  return shared(ctx, "openrouter-models", async () => {
    const body = (await getJson(ctx, OPENROUTER_MODELS_URL)) as { data?: unknown };
    if (!Array.isArray(body.data)) throw new Error("unexpected response shape (no data)");
    return body.data as OrModel[];
  });
}

/** "anthropic/claude-opus-4.5:free" -> { name: "claude-opus-4.5", org: "anthropic" }. */
const orName = (id: string): { name: string; org?: string } => {
  const noTag = id.replace(/:[^/]*$/, "");
  const i = noTag.indexOf("/");
  return i > 0 ? { name: noTag.slice(i + 1), org: noTag.slice(0, i) } : { name: noTag };
};

async function fetchOpenrouter(ctx: SourceCtx, id: string, metric: string, slice: string, pick: (m: OrModel) => number | undefined, fields: string[]): Promise<BenchmarkSource> {
  const models = await openrouterModels(ctx);
  const entries: BenchmarkEntry[] = [];
  for (const m of models) {
    if (typeof m.id !== "string") continue;
    const rating = pick(m);
    if (rating === undefined) continue;
    const { name, org } = orName(m.id);
    entries.push({ name, ...(org !== undefined ? { organization: org } : {}), rating });
  }
  const best = bestPerName(entries);
  if (best.length === 0) throw new Error("no models with " + fields.join("/"));
  return { id, sourceUrl: OPENROUTER_MODELS_URL, datasetUrl: "https://openrouter.ai/docs/api-reference/list-available-models", retrievedAt: ctx.now, metric, fields, slice, kind: "general", entries: best };
}
const aa = (key: string) => (m: OrModel): number | undefined => num(m.benchmarks?.artificial_analysis?.[key]);
const AA_SLICE = "benchmarks.artificial_analysis relayed by OpenRouter (Artificial Analysis' own scores; OpenRouter is not the evaluator)";
export const fetchOpenrouterAaIntelligence = (ctx: SourceCtx) => fetchOpenrouter(ctx, "openrouter-aa-intelligence", "Artificial Analysis Intelligence Index (0-100)", AA_SLICE, aa("intelligence_index"), ["id", "benchmarks.artificial_analysis.intelligence_index"]);
export const fetchOpenrouterAaCoding = (ctx: SourceCtx) => fetchOpenrouter(ctx, "openrouter-aa-coding", "Artificial Analysis Coding Index (0-100)", AA_SLICE, aa("coding_index"), ["id", "benchmarks.artificial_analysis.coding_index"]);
export const fetchOpenrouterAaAgentic = (ctx: SourceCtx) => fetchOpenrouter(ctx, "openrouter-aa-agentic", "Artificial Analysis Agentic Index (0-100)", AA_SLICE, aa("agentic_index"), ["id", "benchmarks.artificial_analysis.agentic_index"]);
export const fetchOpenrouterContext = (ctx: SourceCtx) => fetchOpenrouter(ctx, "openrouter-context", "declared context window (tokens)", "context_length as listed by OpenRouter for the model (provider-declared; says nothing about retrieval quality)", (m) => { const n = num(m.context_length); return n !== undefined && n > 0 ? n : undefined; }, ["id", "context_length"]);

/* ----------------------------------------------------------------- registry */

const AA_META = (name: string, capability: BenchmarkSourceMeta["capability"]): BenchmarkSourceMeta => ({
  benchmarkName: "Artificial Analysis " + name, capability, status: "REPORTED", evidenceQuality: "secondary-relay",
  evaluationConfig: "Artificial Analysis' own evaluation suite, republished through OpenRouter's model list", overall: false,
});

export const SOURCES: SourceDef[] = [
  { id: "lmarena", kind: "general", label: "LMArena text (Hugging Face datasets-server)", fetch: fetchLmarena,
    meta: { benchmarkName: "LMArena text", capability: "general", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "crowd votes, category overall, Elo-style rating", overall: true } },
  { id: "aider", kind: "coding", label: "Aider polyglot (GitHub)", fetch: fetchAider,
    meta: { benchmarkName: "Aider polyglot", capability: "coding", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "225 exercises in 6 languages, two attempts, run by the Aider maintainers", overall: true } },
  { id: "swe-bench", kind: "coding", label: "SWE-bench Verified (GitHub)", fetch: fetchSweBench,
    meta: { benchmarkName: "SWE-bench Verified", benchmarkVersion: "Verified (500 issues)", capability: "coding", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "uniform mini-SWE-agent bash-only scaffold run by the SWE-bench team", overall: true } },
  { id: "epoch-eci", kind: "general", label: "Epoch Capabilities Index", fetch: fetchEpochEci,
    meta: { benchmarkName: "Epoch Capabilities Index", capability: "general", status: "REPORTED", evidenceQuality: "primary", evaluationConfig: "aggregate over many benchmarks, some run by Epoch and some taken from others", overall: true } },
  { id: "livebench", kind: "coding", label: "LiveBench coding (GitHub)", fetch: fetchLivebench,
    meta: { benchmarkName: "LiveBench Coding", capability: "coding", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "LiveBench team runs, code_generation + code_completion, contamination-limited questions", overall: true } },
  { id: "livebench-reasoning", kind: "general", label: "LiveBench reasoning (GitHub)", fetch: fetchLivebenchReasoning,
    meta: { benchmarkName: "LiveBench Reasoning", capability: "reasoning", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "LiveBench team runs, Reasoning category tasks, effort variants averaged by the matcher", overall: false } },
  { id: "bfcl", kind: "general", label: "Berkeley Function Calling Leaderboard (V4 CSV)", fetch: fetchBfcl,
    meta: { benchmarkName: "Berkeley Function Calling Leaderboard", benchmarkVersion: "V4", capability: "tool-calling", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "run by the Gorilla team; FC (native tools) or Prompt mode, best per model", overall: false } },
  { id: "bfcl-websearch", kind: "general", label: "BFCL web search (V4 CSV)", fetch: fetchBfclWebSearch,
    meta: { benchmarkName: "BFCL Web Search", benchmarkVersion: "V4", capability: "research", status: "VERIFIED", evidenceQuality: "primary-uniform", evaluationConfig: "agentic web-search tests of BFCL V4 (search-snippet and no-snippet variants)", overall: false } },
  { id: "terminal-bench", kind: "coding", label: "Terminal-Bench leaderboard (tbench.ai page data)", fetch: fetchTerminalBench,
    meta: { benchmarkName: "Terminal-Bench", capability: "coding", status: "REPORTED", evidenceQuality: "primary", evaluationConfig: "agent+model submissions; the agent scaffold differs between rows", overall: false } },
  { id: "browsergym-webarena", kind: "general", label: "BrowserGym leaderboard: WebArena (Hugging Face Space)", fetch: fetchBrowsergymWebarena,
    meta: { benchmarkName: "WebArena (BrowserGym leaderboard)", capability: "browser", status: "REPORTED", evidenceQuality: "primary", evaluationConfig: "community-submitted agent runs; protocol flags in each row", overall: false } },
  { id: "browsergym-workarena-l1", kind: "general", label: "BrowserGym leaderboard: WorkArena-L1 (Hugging Face Space)", fetch: fetchBrowsergymWorkarenaL1,
    meta: { benchmarkName: "WorkArena-L1 (BrowserGym leaderboard)", capability: "browser", status: "REPORTED", evidenceQuality: "primary", evaluationConfig: "community-submitted agent runs; protocol flags in each row", overall: false } },
  { id: "openrouter-aa-intelligence", kind: "general", label: "Artificial Analysis Intelligence Index via OpenRouter", fetch: fetchOpenrouterAaIntelligence, meta: AA_META("Intelligence Index", "reasoning") },
  { id: "openrouter-aa-coding", kind: "coding", label: "Artificial Analysis Coding Index via OpenRouter", fetch: fetchOpenrouterAaCoding, meta: AA_META("Coding Index", "coding") },
  { id: "openrouter-aa-agentic", kind: "general", label: "Artificial Analysis Agentic Index via OpenRouter", fetch: fetchOpenrouterAaAgentic, meta: AA_META("Agentic Index", "tool-calling") },
  { id: "openrouter-context", kind: "general", label: "Declared context windows (OpenRouter models list)", fetch: fetchOpenrouterContext,
    meta: { benchmarkName: "Declared context window", capability: "long-context", status: "REPORTED", evidenceQuality: "declared", evaluationConfig: "the provider's stated window as listed by OpenRouter; not a retrieval or reasoning-over-length measurement", overall: false } },
];

/** What was looked at and deliberately not ingested, and why (shown by the status route and in the Phase 7 report). */
export const NOT_INGESTED: ReadonlyArray<{ id: string; url: string; reason: string }> = [
  { id: "artificial-analysis-api", url: "https://artificialanalysis.ai/", reason: "its documented V2 API needs an API key (401 without one) and the terms ask for redistribution rights; the same indices are read as a labelled relay through OpenRouter instead" },
  { id: "openrouter-rankings", url: "https://openrouter.ai/rankings", reason: "token share is popularity (usage), not capability; it is never turned into a score" },
  { id: "model-cards", url: "official provider docs / model cards", reason: "unstructured prose with no stable machine-readable form; vendor-reported numbers there would be REPORTED at best and are not scraped" },
];
