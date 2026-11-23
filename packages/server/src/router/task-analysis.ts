/**
 * Task analysis (Phase 8 A): what a prompt really asks for, in structured form, with a five-level
 * complexity class (LOW / MEDIUM / HIGH / MAX / EXTRA) taken from the work's own factors, never from the
 * prompt's length alone. Pure and deterministic: no model call, no clock, no I/O.
 *
 * The VCI/BotPsy brain (OpenClaw, `ModelRouter.setBrain`) may interpret the prompt, but the rules stay
 * authoritative: `reconcileBrain` accepts its opinion only inside fixed bounds (one step either way, never
 * below what the hard signals demand, never for a critical task downwards, never on low confidence, never
 * when invalid or ambiguous). Anything else falls back to the rules and says why.
 */
import { compareLevels, isLevel, levelIndex, LEVELS, type Level } from "./levels.js";
import { namedFiles, taskKind, type TaskKind } from "./brief.js";
import type { Difficulty } from "./rate.js";

export type Complexity = Level;

/** The six factors behind the class, each 0 (none) .. 3 (heavy). */
export interface ComplexityFactors {
  /** How many files the work touches. */
  files: number;
  /** Dependencies, integrations, installs, migrations. */
  dependencies: number;
  /** Reasoning depth: architecture, concurrency, security, algorithms. */
  reasoning: number;
  /** Testing effort. */
  testing: number;
  /** How much context the work needs. Length alone gives at most 1 and only next to another factor. */
  context: number;
  /** What a wrong result costs: production, security, data, money. */
  failureImpact: number;
}

export type Capability = "tools" | "file-edit" | "shell" | "long-context" | "deep-reasoning" | "test-running" | "web" | "vision";

export interface TaskAnalysis {
  /** The user's request, verbatim. */
  request: string;
  /** One line: what is to be achieved (first sentence of the request, trimmed). */
  objective: string;
  category: TaskKind;
  domains: string[];
  complexity: Complexity;
  /** The easy | medium | hard rating the router ranks with (levels.ts LEVEL_FIT). */
  difficulty: Difficulty;
  factors: ComplexityFactors;
  score: number;
  requiredCapabilities: Capability[];
  projectContext: { files: string[]; mentionsWorkspace: boolean };
  deliverables: string[];
  constraints: string[];
  verificationRequirements: string[];
  /** The lowest level a candidate may have for this task. A critical task never relaxes it. */
  minLevel: Level;
  critical: boolean;
  timeConstraint: { minutes: number | null; text: string } | null;
  /** 0..1: how clearly the rules read the prompt (low near a class boundary or with no signals at all). */
  confidence: number;
  reasons: string[];
  /** Who decided the class. */
  source: "rules" | "rules+brain";
  /** What the brain said and what was done with it (always set once a brain opinion was reconciled). */
  brain?: { accepted: boolean; note: string };
}

export interface AnalysisContext {
  /** Number of files in the workspace, when known (a large project raises the context factor a little). */
  workspaceFiles?: number;
  /** Paths the caller marks as critical (auth, payments, migrations): naming one raises the failure impact. */
  criticalPaths?: string[];
}

const DOMAINS: Array<{ domain: string; when: RegExp }> = [
  { domain: "frontend", when: /\b(react|vue|svelte|angular|css|html|ui|component|page|tailwind|browser)\b/i },
  { domain: "backend", when: /\b(api|endpoint|server|route|fastify|express|rest|graphql|middleware)\b/i },
  { domain: "database", when: /\b(sql|database|schema|migration|postgres|sqlite|query|orm|table)\b/i },
  { domain: "devops", when: /\b(docker|ci|pipeline|deploy|kubernetes|terraform|github actions)\b/i },
  { domain: "security", when: /\b(security|auth\w*|vulnerab\w*|encrypt\w*|token|password|permission|xss|csrf|injection)\b/i },
  { domain: "data-ml", when: /\b(model|train\w*|dataset|pandas|notebook|benchmark|embedding)\b/i },
  { domain: "testing", when: /\b(tests?|vitest|jest|pytest|coverage|e2e)\b/i },
  { domain: "docs", when: /\b(readme|docs?|documentation|changelog|comment)\b/i },
  { domain: "systems", when: /\b(rust|c\+\+|kernel|concurren\w*|thread|memory|performance|latency)\b/i },
];

const REASONING_HEAVY = /\b(architect\w*|design (?:a|the) system|race condition|deadlock|concurren\w*|distributed|consensus|algorithm|optimi[sz]\w*|memory leak|performance (?:issue|problem)|scal(?:e|able|ing)|from scratch)\b/i;
const REASONING_LIGHT = /\b(refactor\w*|debug\w*|root cause|integrat\w*|design|implement\w*|migrat\w*|parser|state machine)\b/i;
const DEPENDENCY = /\b(install|dependenc\w*|package|npm|pip|migrat\w*|integrat\w*|upgrade|third[- ]party|sdk|webhook|database)\b/i;
const TESTING = /\b(tests?|unit tests?|e2e|end[- ]to[- ]end|coverage|regression|vitest|jest|pytest|verify|verification)\b/i;
const WIDE = /\b(whole (?:project|app|codebase|repo\w*)|all (?:the )?(?:files|modules|packages)|every (?:file|module|package)|across the (?:codebase|repo\w*|project)|monorepo)\b/i;
const FAILURE_HEAVY = /\b(production|prod\b|payments?|billing|security|auth(?:entication|orization)?|credentials?|secrets?|encrypt\w*|data loss|delete (?:all|the) |drop (?:table|database)|migrat\w*|irreversible|customer data|pii|compliance|release)\b/i;
const FAILURE_LIGHT = /\b(deploy\w*|database|schema|delete|remove|overwrite|breaking change|public api)\b/i;
const MECHANICAL = /\b(typo|rename|format\w*|comment\w*|docstring|readme|explain|what is|what does|how do i|summari[sz]e|translate|list|boilerplate|hello world|one[- ]liner|small change|quick)\b/i;

const CAP_RULES: Array<{ cap: Capability; when: RegExp }> = [
  { cap: "file-edit", when: /\b(fix|implement\w*|add|create|write|refactor\w*|change|update|edit|rename|build|migrat\w*|generate|remove|delete)\b/i },
  { cap: "shell", when: /\b(run|install|build|compile|deploy|script|command|npm|pip|docker|git)\b/i },
  { cap: "test-running", when: /\b(tests?|vitest|jest|pytest|verify|typecheck|lint)\b/i },
  { cap: "web", when: /\b(website|web search|look up|latest version|documentation online|url|https?:\/\/)\b/i },
  { cap: "vision", when: /\b(screenshot|image|diagram|mockup|figma|photo)\b/i },
];

const clamp3 = (n: number): number => Math.max(0, Math.min(3, Math.round(n)));

function firstSentence(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  const m = /^(.{12,240}?[.!?])(?:\s|$)/.exec(t);
  return (m?.[1] ?? t).slice(0, 240);
}

/** Pulls the list-like lines (bullets, numbered) of a prompt as separate asks. */
function listItems(text: string): string[] {
  return text.split(/\r?\n/).map((l) => /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/.exec(l)?.[1]?.trim() ?? "").filter((l) => l !== "").slice(0, 12);
}

function timeConstraintOf(text: string): TaskAnalysis["timeConstraint"] {
  const m = /\b(?:within|in|under|by|before)\s+(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|h)\b/i.exec(text);
  if (m !== null) {
    const n = Number(m[1]);
    return { minutes: /^h/i.test(m[2]!) ? Math.round(n * 60) : Math.round(n), text: m[0] };
  }
  const d = /\b(asap|urgent(?:ly)?|right now|immediately|today|by (?:tomorrow|tonight|end of day|eod)|deadline)\b/i.exec(text);
  return d === null ? null : { minutes: null, text: d[0] };
}

function constraintsOf(text: string): string[] {
  const out: string[] = [];
  const re = /\b(?:do not|don't|dont|never|must not|without|only|must|should not|avoid|keep (?:the )?\w+ (?:the same|unchanged)|no new dependencies)\b[^.\n]{0,120}/gi;
  for (const m of text.matchAll(re)) out.push(m[0]!.trim());
  return [...new Set(out)].slice(0, 10);
}

/** Level index -> class from the weighted score. */
function levelFromScore(score: number): Level {
  if (score < 3) return "low";
  if (score < 6) return "medium";
  if (score < 10) return "high";
  if (score < 14) return "max";
  return "extra";
}

export const difficultyOf = (l: Level): Difficulty => (l === "low" ? "easy" : l === "medium" ? "medium" : "hard");

/** The lowest acceptable level: one step under the class for MAX and EXTRA, the class itself otherwise; a critical task never relaxes. */
export function minLevelFor(complexity: Level, critical: boolean): Level {
  if (critical) return complexity;
  const i = levelIndex(complexity);
  return i >= 3 ? LEVELS[i - 1]! : complexity;
}

export function analyzeTask(prompt: string, ctx: AnalysisContext = {}): TaskAnalysis {
  const text = prompt.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  const files = namedFiles(text);
  const kind = taskKind(text);
  const reasons: string[] = [];

  const critNamed = (ctx.criticalPaths ?? []).filter((p) => p !== "" && text.toLowerCase().includes(p.toLowerCase()));
  const wide = WIDE.test(text);
  const mechanical = MECHANICAL.test(text);
  const bullets = listItems(text).length;

  const f: ComplexityFactors = {
    files: clamp3(wide ? 3 : files.length >= 5 ? 3 : files.length >= 3 ? 2 : files.length >= 1 || bullets >= 3 ? 1 : 0),
    dependencies: clamp3((DEPENDENCY.test(text) ? 1 : 0) + (/\b(migrat\w*|integrat\w*|upgrade)\b/i.test(text) ? 1 : 0) + ((text.match(/\b(?:npm|pip|cargo|docker|api|sdk|webhook)\b/gi) ?? []).length >= 3 ? 1 : 0)),
    reasoning: REASONING_HEAVY.test(text) ? (/\b(distributed|consensus|race condition|deadlock|architect\w*)\b/i.test(text) ? 3 : 2) : REASONING_LIGHT.test(text) ? 1 : 0,
    testing: TESTING.test(text) ? (/\b(e2e|end[- ]to[- ]end|regression|coverage)\b/i.test(text) ? 2 : 1) : 0,
    context: 0,
    failureImpact: clamp3((FAILURE_HEAVY.test(text) ? 2 : FAILURE_LIGHT.test(text) ? 1 : 0) + (critNamed.length > 0 ? 2 : 0) + (/\bproduction\b/i.test(text) && /\b(migrat\w*|delete|drop|payment|security)\b/i.test(text) ? 1 : 0)),
  };
  if (/\n\s*at |Traceback|Error:|stack trace|failing test/i.test(text)) {
    f.context += 1;
    f.reasoning = Math.max(f.reasoning, 1);
    reasons.push("has an error or stack trace");
  }
  if (wide) f.context += 2;
  if ((ctx.workspaceFiles ?? 0) > 2_000) f.context += 1;
  // Length is evidence of context only next to another factor, and never more than one point.
  const others = f.files + f.dependencies + f.reasoning + f.testing + f.failureImpact;
  if (words > 150 && others > 0) f.context += 1;
  f.context = clamp3(f.context);

  let score = f.files * 1.2 + f.dependencies * 1.2 + f.reasoning * 1.8 + f.testing * 0.8 + f.context * 1.0 + f.failureImpact * 1.6;
  if (mechanical && f.failureImpact === 0 && f.reasoning === 0) {
    score = Math.max(0, score - 1.5);
    reasons.push("mechanical or explanatory request");
  }
  if (kind === "question" && f.failureImpact === 0) score = Math.min(score, 2.5);

  const critical = f.failureImpact >= 2;
  let complexity = levelFromScore(score);
  // A critical task is never below MEDIUM, however short its wording.
  if (critical && complexity === "low") {
    complexity = "medium";
    reasons.push("failure impact is high: not treated as trivial");
  }

  if (f.files > 0) reasons.push(`files ${f.files}/3` + (files.length > 0 ? " (" + files.slice(0, 3).join(", ") + ")" : wide ? " (whole project)" : ""));
  if (f.dependencies > 0) reasons.push(`dependencies ${f.dependencies}/3`);
  if (f.reasoning > 0) reasons.push(`reasoning ${f.reasoning}/3`);
  if (f.testing > 0) reasons.push(`testing ${f.testing}/3`);
  if (f.context > 0) reasons.push(`context ${f.context}/3`);
  if (f.failureImpact > 0) reasons.push(`failure impact ${f.failureImpact}/3`);
  if (reasons.length === 0) reasons.push("no complexity factor found");

  const caps = new Set<Capability>();
  if (kind !== "question" && kind !== "review") for (const r of CAP_RULES) if (r.when.test(text)) caps.add(r.cap);
  if (kind === "question" || kind === "review") caps.add("tools");
  else caps.add("tools");
  if (f.reasoning >= 2) caps.add("deep-reasoning");
  if (f.context >= 2 || f.files >= 3) caps.add("long-context");
  if (kind === "tests") caps.add("test-running");

  const domains = DOMAINS.filter((d) => d.when.test(text)).map((d) => d.domain);
  const deliverables = [
    ...(kind === "question" || kind === "review" ? ["an answer or report (no file changes unless asked)"] : []),
    ...(caps.has("file-edit") ? ["the changed or new files in the workspace"] : []),
    ...(caps.has("test-running") || f.testing > 0 ? ["test results"] : []),
    ...listItems(text),
  ].slice(0, 14);
  const verification: string[] = [];
  if (caps.has("file-edit")) verification.push("the project's own check (tests, typecheck or build) must pass after the change");
  if (f.testing > 0) verification.push("the tests the request names must run and pass");
  if (critical) verification.push("critical task: a failing or missing verification is reported, never presented as done");

  // Confidence: distance from the nearest class boundary, and none at all when nothing was read.
  const cuts = [3, 6, 10, 14];
  const dist = Math.min(...cuts.map((c) => Math.abs(score - c)));
  let confidence = Math.min(1, 0.45 + dist / 4);
  if (others === 0 && !mechanical && kind === "task") confidence = Math.min(confidence, 0.5);
  if (words < 4) confidence = Math.min(confidence, 0.5);

  return {
    request: prompt,
    objective: firstSentence(text),
    category: kind,
    domains,
    complexity,
    difficulty: difficultyOf(complexity),
    factors: f,
    score: Math.round(score * 10) / 10,
    requiredCapabilities: [...caps],
    projectContext: { files, mentionsWorkspace: /\b(project|repo|repository|codebase|workspace|folder|this app)\b/i.test(text) || files.length > 0 },
    deliverables,
    constraints: constraintsOf(text),
    verificationRequirements: verification,
    minLevel: minLevelFor(complexity, critical),
    critical,
    timeConstraint: timeConstraintOf(text),
    confidence: Math.round(confidence * 100) / 100,
    reasons,
    source: "rules",
  };
}

/** What a brain may hand in. Anything else is invalid. */
export interface BrainOpinion {
  complexity?: unknown;
  /** 0..1 */
  confidence?: unknown;
  note?: unknown;
}

const BRAIN_MIN_CONFIDENCE = 0.6;
const BRAIN_LOWER_MIN_CONFIDENCE = 0.75;

/**
 * Takes the brain's opinion on the class, within bounds. The result is a NEW analysis (the input is not changed).
 * Rejected: not a known level, no or low confidence, a move of more than one step, a move down on a critical task
 * or below the floor the hard signals set, and any disagreement while the rules themselves are unsure of a class
 * the brain would lower. The reason is kept in `analysis.brain`.
 */
export function reconcileBrain(rules: TaskAnalysis, opinion: BrainOpinion | null | undefined): TaskAnalysis {
  const reject = (note: string): TaskAnalysis => ({ ...rules, brain: { accepted: false, note: "brain opinion not used: " + note + "; rule-based class " + rules.complexity + " kept" } });
  if (opinion === null || opinion === undefined || typeof opinion !== "object") return rules;
  if (typeof opinion.complexity !== "string" || !isLevel(opinion.complexity)) return reject("invalid or missing level");
  const conf = typeof opinion.confidence === "number" && Number.isFinite(opinion.confidence) ? opinion.confidence : null;
  if (conf === null || conf < 0 || conf > 1) return reject("invalid confidence");
  if (conf < BRAIN_MIN_CONFIDENCE) return reject("low confidence " + conf);
  const want = opinion.complexity;
  if (want === rules.complexity) return { ...rules, source: "rules+brain", brain: { accepted: true, note: "brain agrees with the rules (" + want + ")" } };
  const step = levelIndex(want) - levelIndex(rules.complexity);
  if (Math.abs(step) > 1) return reject("it differs by " + Math.abs(step) + " levels (limit 1)");
  if (step < 0) {
    if (rules.critical) return reject("a critical task is never lowered");
    if (conf < BRAIN_LOWER_MIN_CONFIDENCE) return reject("lowering needs confidence " + BRAIN_LOWER_MIN_CONFIDENCE + ", got " + conf);
    if (compareLevels(want, rules.minLevel) < 0 && rules.factors.failureImpact > 0) return reject("below the floor the failure impact sets");
  }
  const complexity: Complexity = want;
  const minLevel = minLevelFor(complexity, rules.critical);
  // The floor never drops below what the hard signals alone demanded.
  const floor = compareLevels(minLevel, rules.minLevel) < 0 && rules.factors.failureImpact > 0 ? rules.minLevel : minLevel;
  return {
    ...rules,
    complexity,
    difficulty: difficultyOf(complexity),
    minLevel: floor,
    source: "rules+brain",
    reasons: [...rules.reasons, "brain moved the class " + rules.complexity + " -> " + complexity + " (confidence " + conf + ")"],
    brain: { accepted: true, note: typeof opinion.note === "string" ? opinion.note.slice(0, 300) : "brain moved the class by one step" },
  };
}

/** The Difficulty the existing brain hook proposes (openclaw BrainAdvice.rating), mapped for reconciliation: easy -> low, medium -> medium, hard -> high. */
export function opinionFromRating(level: Difficulty, confidence: number, note?: string): BrainOpinion {
  return { complexity: level === "easy" ? "low" : level === "medium" ? "medium" : "high", confidence, ...(note !== undefined ? { note } : {}) };
}

const DIFF_IDX: Record<Difficulty, number> = { easy: 0, medium: 1, hard: 2 };

/**
 * The live router ranks by an easy | medium | hard rating. The brain's rating is accepted only inside the same
 * bounds as `reconcileBrain`: confidence at least 0.6 (0.75 to lower), at most one step away, and never lowered when the
 * rules found the task critical. Otherwise the rule-based rating stays and the note says why.
 */
export function boundBrainRating(rules: { level: Difficulty }, analysis: Pick<TaskAnalysis, "critical">, advice: { level: Difficulty; confidence: number } | undefined): { level: Difficulty; accepted: boolean; note: string } {
  if (advice === undefined || advice.level === rules.level) return { level: rules.level, accepted: false, note: "" };
  const keep = (why: string) => ({ level: rules.level, accepted: false, note: "brain rating " + advice.level + " not used (" + why + "); rule-based " + rules.level + " kept" });
  if (!(advice.level in DIFF_IDX) || !Number.isFinite(advice.confidence)) return keep("invalid");
  if (advice.confidence < BRAIN_MIN_CONFIDENCE) return keep("low confidence " + advice.confidence);
  const step = DIFF_IDX[advice.level] - DIFF_IDX[rules.level];
  if (Math.abs(step) > 1) return keep("more than one level away");
  if (step < 0 && analysis.critical) return keep("critical task is never lowered");
  if (step < 0 && advice.confidence < BRAIN_LOWER_MIN_CONFIDENCE) return keep("lowering needs confidence " + BRAIN_LOWER_MIN_CONFIDENCE);
  return { level: advice.level, accepted: true, note: "" };
}
