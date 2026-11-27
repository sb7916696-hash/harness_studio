/**
 * AI desktop apps the registry does not know. The scan finds programs that look like one; the local model judges each from its
 * name and the description inside the program file. A "yes" is listed with the other desktop apps, switched OFF: typing into an
 * unknown window could send a message to a person, so only the user's switch lets the harness connect it.
 * The verdicts are kept per program file, so a program is asked about once.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

export interface FoundProgram {
  id: string;
  name: string;
  path: string | null;
}

export type Verdicts = Record<string, { aiChat: boolean; at: number }>;

/** The id a discovered program is listed under. */
export const foundId = (candidateId: string): string => "found-" + candidateId.replace(/^candidate:/, "").replace(/[^a-z0-9._-]+/gi, "-").toLowerCase();

/** Programs worth asking about: unknown to the registry, with a program file of their own. */
export const judgeable = <T extends FoundProgram>(apps: T[]): T[] => apps.filter((a) => a.id.startsWith("candidate:") && a.path !== null && /\.exe$/i.test(a.path));

export function loadVerdicts(file: string | null): Verdicts {
  if (file === null) return {};
  try {
    const doc: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return {};
    return Object.fromEntries(Object.entries(doc as Verdicts).filter(([, v]) => typeof v?.aiChat === "boolean"));
  } catch {
    return {};
  }
}

const run = promisify(execFile);

/** The description and product name written inside a Windows program file; empty when it has none or on other systems. */
export async function describeProgram(file: string): Promise<string> {
  if (process.platform !== "win32") return "";
  const script = "$v=(Get-Item -LiteralPath $env:PROGRAM_FILE).VersionInfo; \"$($v.ProductName) | $($v.FileDescription) | $($v.CompanyName)\"";
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 15_000, env: { ...process.env, PROGRAM_FILE: file } });
  return stdout.trim().slice(0, 300);
}

export const QUESTION = {
  system: "You sort desktop programs. Answer with only the number of the option.",
  options: [
    "An application with a window where a person chats with an AI assistant or AI coding agent",
    "Something else: a driver, system tool, command-line helper, game, messenger, installer, updater, or a program you are not sure about",
  ],
};

/** Asks the model about each program not judged yet. `ask` returns an option's index, or null when the model cannot be reached. */
export async function judgePrograms(
  apps: FoundProgram[],
  deps: { file: string | null; ask: (system: string, question: string, options: string[]) => Promise<number | null>; describe?: (file: string) => Promise<string>; now?: () => number },
): Promise<Verdicts> {
  const verdicts = loadVerdicts(deps.file);
  let changed = false;
  for (const app of judgeable(apps)) {
    const key = app.path!.toLowerCase();
    if (verdicts[key] !== undefined) continue;
    const description = await (deps.describe ?? describeProgram)(app.path!).catch(() => "");
    const question = "Program name: " + app.name + "\nFile: " + path.basename(app.path!) + "\nDescription inside the file: " + (description || "none");
    const answer = await deps.ask(QUESTION.system, question, QUESTION.options).catch(() => null);
    // No answer: asked again at the next scan.
    if (answer === null) continue;
    verdicts[key] = { aiChat: answer === 0, at: (deps.now ?? Date.now)() };
    changed = true;
  }
  if (changed && deps.file !== null) {
    fs.mkdirSync(path.dirname(deps.file), { recursive: true });
    fs.writeFileSync(deps.file, JSON.stringify(verdicts, null, 2));
  }
  return verdicts;
}
