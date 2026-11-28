/**
 * A command that ends every Node program ends this harness too, with the user's work in it. It is refused in every mode; the model
 * is told to stop only what it started.
 */
const ENDS_ALL_NODE = [
  /\btaskkill\b(?=[^\n&|;]*\/{1,2}im\s+["']?node(?:\.exe)?\b)/i,
  /\bstop-process\b(?=[^\n&|;]*-(?:name|processname)\s+["']?node(?:\.exe)?\b)/i,
  /\bget-process\s+(?:-name\s+)?["']?node["']?\s*\|\s*(?:stop-process|kill)\b/i,
  /\b(?:pkill|killall)\s+(?:-\w+\s+)*["']?node\b/i,
  /\bwmic\b[^\n]*name\s*=\s*['"]?node\.exe['"]?[^\n]*\b(?:delete|terminate)\b/i,
];

export function selfProtectRefusal(command: string): string | null {
  if (!ENDS_ALL_NODE.some((r) => r.test(command))) return null;
  return "Refused: this ends every Node program on the computer, including this harness. Stop only what you started: KillShell for a background command, or its own process id.";
}
