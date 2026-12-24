/**
 * A chat app cannot write files on this computer. It gives each file in its reply as a line naming it followed by a code block, and
 * Harness-Studio writes it with its own Write tool (its permissions, checkpoints and checks apply). Only a block that is named as a file is
 * taken, only inside the workspace, and nothing in a file's content is ever read as a command.
 */

/** A code block as markdown, with a fence longer than any run of backticks inside it. */
export function fenced(code: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return fence + "\n" + code + "\n" + fence;
}

export interface ReplyFile {
  path: string;
  content: string;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*[\w+#.-]*\s*$/;
const FILE_LINE = /^[\s>#*_-]*(?:file|file ?name|file path|path)\s*[*_]*\s*[:：][\s`"'*]*([^`"'*\n]+?)[\s`"'*]*$/i;
/** Between the naming line and its block a chat may show the language and its own buttons ("html", "Copy code"). */
const LABEL_MAX = 30;
const LABEL_LINES = 3;
/** The path the instructions use as an example. */
export const EXAMPLE_PATH = "path/to/file.ext";

/** A path inside the workspace, in forward slashes, or null. */
export function workspacePath(named: string): string | null {
  const p = named.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (p === "" || p.length > 200 || p === EXAMPLE_PATH || p.endsWith("/")) return null;
  // Absolute paths, drive letters, home shortcuts and anything a file name cannot hold.
  if (p.startsWith("/") || p.startsWith("~") || /[<>:"|?*\x00-\x1f]/.test(p)) return null;
  if (p.split("/").some((part) => part === ".." || part === "" || part === ".")) return null;
  return p;
}

/** The files named in a reply (the last one of a name wins), and the reply without those blocks. */
export function parseFileBlocks(reply: string): { files: ReplyFile[]; rest: string } {
  const lines = reply.split(/\r\n?|\n/);
  const files = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE.exec(lines[i]!);
    if (open === null) {
      rest.push(lines[i]!);
      continue;
    }
    const mark = open[1]!;
    const closes = (line: string): boolean => line.trim().startsWith(mark) && line.trim().replace(new RegExp("^" + mark[0] + "+"), "") === "";
    const endFrom = (nested: boolean): number => {
      let inside = 0;
      for (let at = i + 1; at < lines.length; at++) {
        if (closes(lines[at]!)) {
          if (inside === 0) return at;
          inside--;
        } else if (nested && lines[at]!.trim().startsWith(mark) && FENCE.test(lines[at]!)) inside++;
      }
      return lines.length;
    };
    // A README holds code blocks of its own, and many models fence it with the same three marks: those pairs belong to the file.
    const before = rest.filter((l) => l.trim() !== "").slice(-2).join("\n");
    let end = endFrom(/\.(?:md|mdx|markdown)\W*$/im.test(before) || /^\s*[`~]{3,}\s*(?:md|mdx|markdown)\b/i.test(lines[i]!));
    if (end >= lines.length) end = endFrom(false);
    if (end >= lines.length) {
      // A block that is never closed may be cut off: it is not written.
      rest.push(...lines.slice(i));
      break;
    }
    let named: string | null = null;
    let labels = 0;
    for (let back = rest.length - 1; back >= 0 && labels <= LABEL_LINES; back--) {
      const line = rest[back]!.trim();
      if (line === "") continue;
      const hit = FILE_LINE.exec(line);
      if (hit !== null) {
        named = workspacePath(hit[1]!);
        if (named !== null) rest.splice(back, 1);
        break;
      }
      if (line.length > LABEL_MAX || FENCE.test(line)) break;
      labels++;
    }
    const content = lines.slice(i + 1, end).join("\n");
    if (named !== null && content.trim() !== "") files.set(named, content.endsWith("\n") ? content : content + "\n");
    else rest.push(...lines.slice(i, end + 1));
    i = end;
  }
  return { files: [...files].map(([path, content]) => ({ path, content })), rest: rest.join("\n").trim() };
}

/** What a text-only app is told, on top of the command instructions. */
export const FILE_INSTRUCTIONS = [
  "You cannot create files on this computer and are not asked to: Harness-Studio writes them from your reply.",
  "For every file to create or replace, write a line `File: " + EXAMPLE_PATH + "` (the real relative path) and directly under it ONE code block holding the complete file, never shortened. Do not also send a Write command for it.",
  "If a file itself contains ``` , fence its block with ```` instead. Give all files in one reply.",
  "When the results show the files were written, answer in one or two sentences without repeating them.",
].join("\n");
