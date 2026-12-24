/**
 * Skill router: which of the installed skills a model hears about.
 *
 * Two questions, answered without asking a model:
 *  - What fits this PROJECT? A short list goes into the system prompt: skills about the languages and tools the project really uses,
 *    and the ones that help in any project (debugging, review, tests, git). A skill about a tool the project does not use stays out.
 *  - What fits this TASK? The words of the prompt are matched against every installed skill, whatever the project uses, and the best
 *    ones are named with the prompt (skillsForTask). A rare word that both share ("kubernetes") counts for more than a common one.
 * Words are matched whole: "go" is not in "google", and "ci" is not in "decision".
 */
import type { ProjectStack } from "../context/project-stack.js";
import type { SkillBody, SkillHeader } from "../skills/skills.js";

export interface SkillRelevance {
  skill: SkillHeader;
  score: number;
  reasons: string[];
}

/** Minimum score to be listed, and the most that are listed: a small model loses the task in a long list. */
const RELEVANCE_THRESHOLD = 30;
const MOST_LISTED = 24;
const MOST_PER_TECH = 4;

/** Tools, languages and products a skill can be about. One the project does not use keeps the skill off its list. */
const TECH = new Set((
  "react vue svelte angular nextjs next.js nuxt astro remix vite webpack tailwind shadcn redux jquery electron tauri qt flutter expo ionic android ios swift swiftui kotlin " +
  "node.js nodejs express fastify nestjs koa hono bun deno graphql grpc prisma drizzle postgres postgresql mysql sqlite mongodb redis supabase firebase clerk stripe " +
  "python django flask fastapi pydantic pandas numpy pytorch tensorflow rust cargo tokio golang java spring csharp dotnet .net php laravel wordpress ruby rails elixir scala haskell " +
  "docker kubernetes helm terraform ansible jenkins aws gcp azure vercel netlify cloudflare railway render snowflake dbt spark kafka airflow " +
  "selenium cypress playwright puppeteer figma canva notion slack discord telegram salesforce hubspot shopify unity unreal godot blender solidity ethereum " +
  "langchain llamaindex huggingface openai anthropic excel powerpoint docx xlsx pptx pdf wasm webgl threejs three.js zod typescript javascript powershell bash"
).split(" "));

/** Names the project scan and the skills write differently. */
const ALIASES: Record<string, string[]> = {
  "node.js": ["nodejs", "node"], nodejs: ["node.js", "node"], "next.js": ["nextjs"], nextjs: ["next.js"], typescript: ["ts"], javascript: ["js"],
  postgresql: ["postgres"], postgres: ["postgresql"], go: ["golang"], golang: ["go"], "c#": ["csharp", "dotnet", ".net"], "three.js": ["threejs"],
};

/** What people call the files a skill is named after. */
const SAID_FOR: Array<[RegExp, string]> = [
  [/\bword (document|file|doc|report)s?\b|\b(ms|microsoft) word\b|\bdocx?\b/i, "docx"],
  [/\bpower ?points?\b|\bslide ?(deck|show)s?\b|\bslides\b|\bpptx?\b/i, "pptx"],
  [/\bexcel\b|\bspread ?sheets?\b|\bxlsx?\b|\bcsv\b/i, "xlsx"],
  [/\bpdfs?\b/i, "pdf"],
  [/\bdocker ?files?\b|\bcontainer(s|ize)?\b/i, "docker"],
];

/** Work that comes up in every code project. */
const GENERAL = /\b(debug(ging)?|code review|review(ing)? code|refactor(ing)?|test[- ]driven|tdd|unit tests?|git|commit messages?|pull requests?|root cause|systematic|implementation plan|writing plans|brainstorm(ing)?|security review|verification|find a specialist skill)\b/i;

const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9.#+]+/).map((w) => w.replace(/^[.+]+(?=[a-z0-9]{4,})|[.+]+$/g, "")).filter((w) => w !== "");

/** "tests", "testing" and "tested" are one word here. Only for matching, never shown. */
const stem = (w: string): string => (w.length <= 4 ? w.replace(/s$/, "") : w.replace(/(ies)$/, "y").replace(/(ing|ers|er|ed|es|s)$/, "").replace(/(.)\1$/, "$1"));

function projectTech(stack: ProjectStack): Set<string> {
  const out = new Set<string>();
  const add = (name: string): void => {
    const n = name.toLowerCase().trim();
    for (const w of [n, ...wordsOf(n)]) {
      out.add(w);
      for (const a of ALIASES[w] ?? []) out.add(a);
    }
  };
  for (const lang of stack.languages) add(lang);
  for (const item of stack.items) add(item.name);
  return out;
}

export function analyzeSkillRelevance(skills: Iterable<SkillBody>, projectStack: ProjectStack, _workspaceRoot: string): SkillRelevance[] {
  const tech = projectTech(projectStack);
  const families = new Set(projectStack.items.map((i) => i.family.toLowerCase()));
  const results: SkillRelevance[] = [];
  for (const skill of skills) {
    if (!skill.autoinvoke) continue;
    const named = new Set(wordsOf(skill.id + " " + skill.name));
    const told = new Set(wordsOf(skill.description));
    const uses = (w: string): boolean => tech.has(w);
    // Named after something this project does not use: not for this project (the task can still ask for it by name).
    const foreign = [...named].find((w) => TECH.has(w) && !uses(w));
    const own = [...named].filter((w) => uses(w));
    if (foreign !== undefined && own.length === 0) continue;
    let score = 0;
    const reasons: string[] = [];
    if (own.length > 0) {
      score += 40 + 10 * Math.min(2, own.length - 1);
      reasons.push("made for " + own.slice(0, 3).join(", "));
    }
    const mentioned = [...told].filter((w) => uses(w) && TECH.has(w) && !named.has(w));
    if (mentioned.length > 0) {
      score += Math.min(30, 10 + 10 * mentioned.length);
      reasons.push("mentions " + mentioned.slice(0, 3).join(", "));
    }
    const elsewhere = [...told].filter((w) => TECH.has(w) && !uses(w)).length;
    if (own.length === 0 && elsewhere > mentioned.length) score -= 20;
    if (foreign !== undefined) score -= 25;
    if (GENERAL.test(skill.name + " " + skill.id.replace(/-/g, " "))) {
      score += 35;
      reasons.push("useful in any project");
    } else if (GENERAL.test(skill.description)) {
      score += 10;
      reasons.push("about code work");
    }
    const family = [...named].find((w) => families.has(w));
    if (family !== undefined) {
      score += 20;
      reasons.push(family + " project");
    }
    if (skill.source === "project") {
      score += 30;
      reasons.push("installed for this project");
    }
    // What a project keeps for itself is listed even when nothing else is known about it, unless it is about something else entirely.
    if (score >= RELEVANCE_THRESHOLD && reasons.some((r) => r !== "installed for this project")) {
      results.push({ skill: { id: skill.id, name: skill.name, description: skill.description, source: skill.source }, score, reasons });
    }
  }
  return results.sort((a, b) => b.score - a.score || a.skill.id.length - b.skill.id.length);
}

export function filterRelevantSkills(skills: Iterable<SkillBody>, projectStack: ProjectStack, workspaceRoot: string): SkillBody[] {
  const all = [...skills];
  const relevantIds = new Set(analyzeSkillRelevance(all, projectStack, workspaceRoot).map((r) => r.skill.id));
  return all.filter((s) => relevantIds.has(s.id));
}

export function buildSkillCatalogForPrompt(skills: Iterable<SkillBody>, projectStack: ProjectStack, workspaceRoot: string): string | null {
  const all = [...skills];
  const relevance = analyzeSkillRelevance(all, projectStack, workspaceRoot);
  if (relevance.length === 0) return null;
  // Fifteen skills about one language would push out everything else.
  const perTech = new Map<string, number>();
  const varied = relevance.filter((r) => {
    const about = /^made for ([^,]+)/.exec(r.reasons[0] ?? "")?.[1];
    if (about === undefined) return true;
    perTech.set(about, (perTech.get(about) ?? 0) + 1);
    return perTech.get(about)! <= MOST_PER_TECH;
  });
  const rows = varied.slice(0, MOST_LISTED).map((r) => {
    const desc = r.skill.description.length > 100 ? r.skill.description.slice(0, 100).trimEnd() + "…" : r.skill.description;
    return `<skill id="${r.skill.id}" name="${r.skill.name}" relevance="${r.score}">${desc} (reasons: ${r.reasons.join(", ")})</skill>`;
  });
  const hidden = all.filter((s) => s.autoinvoke).length - rows.length;
  if (hidden > 0) rows.push("(" + hidden + " more skills are installed for other work. Skill with {\"query\": \"what you need\"} finds them.)");
  return rows.join("\n");
}

/** Words that say nothing about what a task is about. */
const COMMON = new Set((
  "a an the and or of to in on for with from by as at is are be was were it its this that these those i me my we our you your he she they them not no yes do does did done can could should would will may must " +
  "please make made want need use using used when what which who how why where all any every some each other also just only more most very then than there here now new old good best better " +
  "help give get set put let run show tell write create add change update build fix file files folder code project app application thing things work working user users task tasks prompt answer question " +
  "about into over out up down so if but like hey hi hello okey ok one two three first last after before while same skill skills claude agent guide complete comprehensive"
).split(" ").map(stem));

export interface TaskSkill {
  skill: SkillBody;
  score: number;
  /** The words of the prompt it was found by. */
  words: string[];
  /** Found by several telling words, one of them in its name: worth loading without being asked. */
  strong: boolean;
}

/** The installed skills that fit what a prompt asks for, best first. Empty for small talk and for tasks no skill is about. */
export function skillsForTask(prompt: string, skills: Iterable<SkillBody>, opts: { stack?: ProjectStack; most?: number } = {}): TaskSkill[] {
  const all = [...skills].filter((s) => s.autoinvoke && s.description !== "");
  if (all.length === 0) return [];
  // The task is said at the start and the end; what is pasted in between is material.
  const text = prompt.length > 2400 ? prompt.slice(0, 1600) + " " + prompt.slice(-800) : prompt;
  const asked = new Map<string, string>();
  for (const w of wordsOf(text)) {
    const s = stem(w);
    if (s.length >= 2 && !COMMON.has(s) && !/^\d+$/.test(s) && !asked.has(s)) asked.set(s, w);
  }
  for (const [said, name] of SAID_FOR) if (said.test(text)) asked.set(stem(name), name);
  if (asked.size === 0) return [];
  const docs = all.map((skill) => ({ skill, name: new Set(wordsOf(skill.id.replace(/-/g, " ") + " " + skill.name).map(stem)), about: new Set(wordsOf(skill.description).map(stem)) }));
  const seenIn = new Map<string, number>();
  for (const s of asked.keys()) seenIn.set(s, docs.filter((d) => d.name.has(s) || d.about.has(s)).length);
  const tech = opts.stack !== undefined ? projectTech(opts.stack) : new Set<string>();
  const out: TaskSkill[] = [];
  for (const d of docs) {
    // Made for a tool that neither the task names nor the project uses ("django-security" for a React app).
    const madeFor = wordsOf(d.skill.id + " " + d.skill.name).filter((w) => TECH.has(w));
    if (madeFor.length > 0 && !madeFor.some((w) => tech.has(w) || asked.has(stem(w)) || (ALIASES[w] ?? []).some((a) => asked.has(stem(a))))) continue;
    let score = 0;
    const words: string[] = [];
    let inName = 0;
    for (const [s, w] of asked) {
      const idf = Math.log(1 + all.length / (1 + (seenIn.get(s) ?? 0)));
      if (d.name.has(s)) { score += 3 * idf; inName++; words.push(w); }
      else if (d.about.has(s)) { score += idf; words.push(w); }
    }
    // A name that says exactly what is asked beats a long name that only touches it.
    if (inName > 0) score *= 0.6 + 0.4 * (inName / Math.max(1, [...d.name].filter((x) => !COMMON.has(x)).length));
    if (inName === 0 && words.length < 3) continue;
    if (score < 5) continue;
    out.push({ skill: d.skill, score: Math.round(score * 10) / 10, words, strong: inName > 0 && (score >= 9 || words.length >= 0.6 * asked.size) && (words.length >= 2 || SAID_FOR.some(([, name]) => d.name.has(stem(name)) && words.includes(name))) });
  }
  out.sort((a, b) => b.score - a.score || a.skill.id.length - b.skill.id.length);
  const best = out[0]?.score ?? 0;
  return out.filter((s) => s.score >= best * 0.55).slice(0, opts.most ?? 3);
}

/** A skill that is loaded with the prompt is at most this long; a longer one is named, and the model loads it. */
const LOAD_AT_MOST = 8_000;

/**
 * What the model is told about the skills for its task. The best one comes with its text when the match is strong and it is one the user
 * installed: skills that lie in the project folder came with somebody's code, so those are only named.
 */
export function taskSkillNote(found: TaskSkill[]): string | null {
  const top = found[0];
  if (top === undefined) return null;
  const line = (f: TaskSkill): string => "- " + f.skill.id + ": " + f.skill.description.replace(/\s+/g, " ").slice(0, 160);
  if (top.strong && top.skill.source !== "project" && top.skill.markdown.length <= LOAD_AT_MOST) {
    const rest = found.slice(1);
    return "The installed skill \"" + top.skill.id + "\" fits this task and is loaded below. Follow it where it helps; what the user asked for comes first." +
      (rest.length > 0 ? "\nAlso fitting (load with the Skill tool if needed):\n" + rest.map(line).join("\n") : "") +
      "\n\n--- SKILL " + top.skill.id + " (its files are in " + top.skill.baseDir + ") ---\n" + top.skill.markdown.trim();
  }
  return "Installed skills that fit this task. Load the best one with the Skill tool (its exact id) before you start, unless the task is too small to need it:\n" + found.map(line).join("\n");
}
