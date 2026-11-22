/**
 * Public benchmark sources with a machine-readable form. Only sources seen answering are listed; each has its
 * own metric and slice, and they fail independently (the store keeps every other source's data).
 *
 * lmarena        LMArena text leaderboard, Hugging Face datasets-server /filter (config text, split latest, category overall). Elo-style `rating`.
 * aider          Aider polyglot coding leaderboard, aider/website/_data/polyglot_leaderboard.yml in the Aider-AI/aider repo. `pass_rate_2` (% of 225 exercises).
 * swe-bench      SWE-bench "Verified" board from the official swe-bench.github.io repo, rows of the uniform mini-SWE-agent scaffold. `resolved` (%).
 * epoch-eci      Epoch AI Capabilities Index, https://epoch.ai/data/eci_scores.csv (CC BY 4.0). `eci`.
 * livebench      LiveBench coding categories, newest public/table_*.csv in LiveBench/livebench.github.io. Mean of code_generation and code_completion (%).
 */
import { parseCsv, parseYamlRecords } from "./parse.js";
import type { BenchmarkEntry, BenchmarkSource, FetchLike, SourceKind } from "./types.js";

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
    entries.push({ name, rating, ...(typeof n === "number" ? { votes: n } : {}) });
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
    entries.push({ name, ...(typeof org === "string" ? { organization: org } : {}), rating: resolved });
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
    entries.push({ name, ...(r["Organization"] ? { organization: r["Organization"] } : {}), rating, ...(lo !== undefined ? { ratingLower: lo } : {}), ...(hi !== undefined ? { ratingUpper: hi } : {}) });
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

const EFFORT_MARK = /-(thinking|base|auto|minimal|low|medium|high|xhigh)(?=-|$)/;

/** "claude-opus-4-5-20251101-thinking-64k-high-effort" becomes "claude-opus-4-5-20251101 (thinking-64k-high-effort)": the matcher averages effort variants. */
export function livebenchName(raw: string): string {
  const m = EFFORT_MARK.exec(raw);
  if (m === null || m.index === 0) return raw;
  return raw.slice(0, m.index) + " (" + raw.slice(m.index + 1) + ")";
}

export async function fetchLivebench(ctx: SourceCtx): Promise<BenchmarkSource> {
  let file = LIVEBENCH_FALLBACK;
  try {
    const list = (await getJson(ctx, LIVEBENCH_LIST)) as Array<{ name?: unknown }>;
    const names = (Array.isArray(list) ? list : []).map((x) => x.name).filter((n): n is string => typeof n === "string" && /^table_\d{4}_\d{2}_\d{2}\.csv$/.test(n)).sort();
    if (names.length > 0) file = names.at(-1)!;
  } catch { /* the listing is a convenience; the fallback file is a real one */ }
  const url = LIVEBENCH_RAW + file;
  const rows = parseCsv(await getText(ctx, url));
  const entries: BenchmarkEntry[] = [];
  for (const r of rows) {
    const model = r["model"];
    if (model === undefined || model === "") continue;
    const vals = LIVEBENCH_CODING.map(([a, b]) => numStr(r[a]) ?? numStr(r[b])).filter((v): v is number => v !== undefined);
    if (vals.length === 0) continue;
    entries.push({ name: livebenchName(model), rating: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1000) / 1000 });
  }
  if (entries.length === 0) throw new Error("no coding rows parsed from " + file);
  const d = /table_(\d{4})_(\d{2})_(\d{2})\.csv/.exec(file);
  return {
    id: "livebench",
    sourceUrl: url,
    datasetUrl: "https://livebench.ai/",
    retrievedAt: ctx.now,
    ...withDate(d !== null ? d[1] + "-" + d[2] + "-" + d[3] : undefined),
    metric: "coding score (mean of code_generation and code_completion, %)",
    fields: ["model", "code_generation", "code_completion"],
    slice: file + ", Coding category",
    kind: "coding",
    entries,
  };
}

export const SOURCES: SourceDef[] = [
  { id: "lmarena", kind: "general", label: "LMArena text (Hugging Face datasets-server)", fetch: fetchLmarena },
  { id: "aider", kind: "coding", label: "Aider polyglot (GitHub)", fetch: fetchAider },
  { id: "swe-bench", kind: "coding", label: "SWE-bench Verified (GitHub)", fetch: fetchSweBench },
  { id: "epoch-eci", kind: "general", label: "Epoch Capabilities Index", fetch: fetchEpochEci },
  { id: "livebench", kind: "coding", label: "LiveBench coding (GitHub)", fetch: fetchLivebench },
];
