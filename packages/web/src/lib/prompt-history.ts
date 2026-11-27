/**
 * The prompts the user has sent, so Up in the composer brings them back (like a shell).
 * Kept in this browser; the open session's own prompts are added on top.
 */
const KEY = "hs.prompt-history";
const MAX = 200;

function stored(): string[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function rememberPrompt(text: string): void {
  if (text.trim() === "") return;
  try {
    window.localStorage.setItem(KEY, JSON.stringify([...stored().filter((v) => v !== text), text].slice(-MAX)));
  } catch {
    // Private window or full storage: history is a convenience only.
  }
}

/** Oldest first, newest last, without repeats: earlier sessions, then this one. */
export function promptHistory(sessionPrompts: string[]): string[] {
  const all = [...stored(), ...sessionPrompts].filter((v) => v.trim() !== "");
  return all.filter((v, i) => all.lastIndexOf(v) === i);
}
