/**
 * Some models write a command into their reply instead of calling the tool. The reply is not Markdown there: read as Markdown it
 * loses its backticks and floods the chat, so each such block is shown folded, as it was written, under one short line.
 */
export interface CommandBlock {
  /** "Write server/src/app.js", or "a command" when it cannot be told. */
  title: string;
  raw: string;
}

const STARTS = /^\s*(?:<tool_call>|<function=)/;
const ENDS = /<\/tool_call>|<\/function>\s*$/;

function title(raw: string): string {
  const name = /"name"\s*:\s*"([\w.-]+)"/.exec(raw)?.[1] ?? /<function=([\w.-]+)>/.exec(raw)?.[1];
  const target = /"(?:file_path|command)"\s*:\s*"((?:[^"\\]|\\.){1,160})/.exec(raw)?.[1] ?? /<parameter=(?:file_path|command)>\s*([^\n<]{1,160})/.exec(raw)?.[1];
  const short = target?.replace(/\\\\/g, "\\").replace(/\\[nt].*$/s, "").slice(0, 80);
  return [name ?? "a command", short].filter((p) => p !== undefined && p !== "").join(" ");
}

/** The command block that starts on line `from`, and the line after it; null when that line starts none. An unfinished one runs to the end. */
export function commandBlockAt(lines: string[], from: number): { block: CommandBlock; next: number } | null {
  if (!STARTS.test(lines[from] ?? "")) return null;
  let end = from;
  // A function block inside a tool_call closes twice: the outer tag, when there is one, ends it.
  const outer = /^\s*<tool_call>/.test(lines[from]!);
  while (end < lines.length - 1 && !(outer ? lines[end]!.includes("</tool_call>") : ENDS.test(lines[end]!))) end++;
  const raw = lines.slice(from, end + 1).join("\n");
  return { block: { title: title(raw), raw }, next: end + 1 };
}
