/**
 * How hard a prompt is: easy, medium or hard, from its words, size and shape. Free and
 * instant, so every prompt gets it with no model call.
 */
export type Difficulty = "easy" | "medium" | "hard";

export interface Rating {
  level: Difficulty;
  /** 0..1: how clear the rules were. */
  confidence: number;
  why: string[];
}

const HARD = /\b(master ?prompt\w*|specification|full (?:system|application)|architect\w*|design (?:a|the) system|refactor\w*|migrat\w*|race condition|deadlock|memory leak|concurren\w*|security audit|vulnerab\w*|performance (?:issue|problem)|optimi[sz]e\w*|from scratch|whole (?:project|app|codebase)|all (?:the )?files|end[- ]to[- ]end|production[- ]ready|full[- ]stack|e-?commerce|authentication|distributed|scal(?:e|able|ing))\b/i;
const MEDIUM = /\b(build (?:it|this|that|everything)|finish (?:it|the|all|this|everything)|implement\w*|add (?:a |an )?(?:feature|endpoint|page|route|test)|write (?:a |the )?tests?|integrat\w*|build (?:a|an|the)|create (?:a|an|the)|fix (?:a|the) bug|debug\w*|api|component|module|function that|script that|parse|convert|verification failed|fix (?:it|this|that|these|what|whatever|every\w*|all|any)|test (?:it|the|this|that|every\w*|all|each)|write (?:a |an |the )?\w+ that|encrypt\w*|ransomware|malware|review\w*|analy[sz](?:e|ing|is)|investigat\w*|sub-?agents?|audit)\b/i;
const EASY = /\b(typo|rename|format\w*|comment\w*|docstring|readme|boilerplate|hello world|one[- ]liner|small change|quick)\b/i;
/** Easy only where a sentence asks for it: "fix what does not work" or "a shopping list app" asks for something else. */
const EASY_ASK = /(?:^|[.!?\n:;]\s*|\b(?:please|can you|could you|and|then|just)\s+)(explain|what is|what does|how do i|summari[sz]e|translate|list)\b/i;
const FILE = /[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|java|cs|cpp|c|rb|php|kt|swift|vue|svelte|html|css|sql|md|json|ya?ml)\b/g;

export function ratePrompt(prompt: string): Rating {
  const why: string[] = [];
  let score = 0;
  const words = prompt.trim().split(/\s+/).filter(Boolean).length;
  const hard = HARD.exec(prompt);
  if (hard !== null) {
    score += 3;
    why.push("asks for " + hard[0].toLowerCase());
  }
  const medium = MEDIUM.exec(prompt);
  if (medium !== null) {
    score += 1.5;
    why.push("asks to " + medium[0].toLowerCase());
  }
  // "Review both files, then list the findings" is the review, not the list.
  const easy = EASY.exec(prompt)?.[1] ?? (hard === null && medium === null ? EASY_ASK.exec(prompt)?.[1] : undefined);
  if (easy !== undefined) {
    score -= 1.5;
    why.push("small task (" + easy.toLowerCase() + ")");
  }
  const files = (prompt.match(FILE) ?? []).length;
  if (files >= 3) {
    score += 2;
    why.push(files + " files named");
  }
  if (/\n\s*at |Traceback|Exception|Error:|stack trace|failing test/i.test(prompt)) {
    score += 1;
    why.push("has an error or stack trace");
  }
  if (words > 120) {
    score += 1.5;
    why.push(words + " words long");
  } else if (words > 40) {
    score += 0.5;
  } else if (words < 8 && score <= 0) {
    score -= 1;
    why.push("short");
  }
  const level: Difficulty = score >= 3 ? "hard" : score >= 1 ? "medium" : "easy";
  // Near a boundary the rules are less sure.
  const distance = Math.min(Math.abs(score - 1), Math.abs(score - 3));
  return { level, confidence: Math.min(1, 0.4 + distance / 3), why: why.length > 0 ? why : ["nothing special asked"] };
}

/** Greetings, thanks and small talk. Anything naming code, files or an action is not one of these. */
const SMALL_TALK = /^(?:hi+|hey+|hello+|hiya|yo|sup|howdy|greetings|good (?:morning|afternoon|evening|night)|thanks?(?: you)?|thank u|thx|ty|cheers|ok(?:ay)?|cool|nice|great|bye|goodbye|see you|how are you(?: doing)?|how's it going|what's up|who are you|what are you|what can you do|are you there)\b/i;
const WORK_WORDS = /\b(?:code|file|files|folder|project|repo|repository|function|class|bug|error|fix|build|create|make|write|add|delete|remove|run|test|install|deploy|implement|refactor|change|update|edit|debug|explain|api|app|page|script|hello world|python|javascript|typescript|java|rust|golang|html|css|sql|react|node)\b/i;

/** What may follow a greeting in a message that is still only small talk. */
const FILLER = /^(?:[\s,.!?:;'"()-]|\b(?:there|all|everyone|folks|team|buddy|bro|man|sir|mate|friend|again|so|very|much|a lot|doing|going|today|tonight|you|your|for|the|that|this|help|well|good|fine|and|im|i'm|am)\b)*$/i;

/** Whether the message holds nothing but greetings, thanks and the like. */
function onlyTalk(text: string): boolean {
  let rest = text;
  for (;;) {
    const found = SMALL_TALK.exec(rest.replace(/^[^a-z]+/i, ""));
    if (found === null) return rest !== text && FILLER.test(rest);
    rest = rest.replace(/^[^a-z]+/i, "").slice(found[0].length);
  }
}

/**
 * A conversational prompt ("hi", "thanks", "who are you"): answered on the fast path, with no
 * agent scan, no connection work, no brief and no tools sent. Strict on purpose: a wrong "no"
 * only costs the normal path, a wrong "yes" would leave a real task without tools.
 */
export function isConversation(prompt: string): boolean {
  const text = prompt.trim();
  if (text === "" || text.length > 80 || text.split(/\s+/).length > 12) return false;
  if ((text.match(FILE) ?? []).length > 0 || WORK_WORDS.test(text) || /[`{}<>/\\]/.test(text)) return false;
  return onlyTalk(text);
}
