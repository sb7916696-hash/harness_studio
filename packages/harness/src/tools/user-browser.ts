/**
 * Keeps the agent out of the user's own browser. A host that has its own browser (the server's Browser tool) sets
 * `HARNESS_OWN_BROWSER=1` in its own process (child processes never receive HARNESS_* variables); a shell command that
 * would hand a web address to the operating system's browser is then refused with advice, before anything runs. Programs
 * that open pages by themselves honour `BROWSER`, which the server sets to a no-op.
 */

/** Where a command starts: the line, after `;`, `&`, `|`, `(`, `{`, or inside `cmd /c` and `-c`/`-Command`. */
const AT = String.raw`(?:^|[;&|({\n]|\bcmd(?:\.exe)?\s+/{1,2}[ck]\s|\s-(?:c|command)\s)\s*(?:&\s*)?["']?`;
/** The rest of one simple command. */
const REST = String.raw`[^;&|\n]*?`;
const URL = String.raw`["']?(?:https?://|www\.)`;
const BROWSERS = String.raw`(?:chrome|msedge|firefox|brave|opera|iexplore|safari)(?:\.exe)?`;

const OPENERS: RegExp[] = [
  // start / Start-Process / Invoke-Item / explorer / xdg-open / open <address>
  new RegExp(AT + String.raw`(?:start(?:\.exe)?|start-process|saps|invoke-item|ii|explorer(?:\.exe)?|xdg-open|sensible-browser|x-www-browser|gnome-open|kde-open|open|wslview)(?=\s)` + REST + URL, "im"),
  // start / Start-Process a browser by name
  new RegExp(AT + String.raw`(?:start(?:\.exe)?|start-process|saps)(?=\s)(?:\s+(?:""|''|/\w+|-filepath))*\s+["']?(?:[^"';&|\n]*[\\/])?` + BROWSERS + String.raw`(?=["'\s;&|]|$)`, "im"),
  new RegExp(String.raw`\brundll32(?:\.exe)?\s+url\.dll\s*,\s*(?:FileProtocolHandler|OpenURL)`, "i"),
  new RegExp(String.raw`\bpython[\d.]*(?:\.exe)?\s+-m\s+webbrowser\b`, "i"),
  // a browser program run on an address: `"C:\...\chrome.exe" https://...`
  new RegExp(AT + String.raw`(?:[^"';&|\n]*[\\/])?(?:chrome|msedge|firefox|brave|google-chrome|chromium)(?:\.exe)?["']?(?=\s)` + REST + URL, "im"),
];

/** True when the command would show a page in the user's own browser. A headless browser run is not that. */
export function opensUserBrowser(command: string): boolean {
  if (/(?:^|\s)--?headless\b/i.test(command)) return false;
  return OPENERS.some((pattern) => pattern.test(command));
}

/** Why this command must not run, or null when it may. The guard is on only where the host says it has its own browser. */
export function userBrowserRefusal(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return env.HARNESS_OWN_BROWSER === "1" && opensUserBrowser(command)
    ? "Not run: this would open the user's own browser, which the agent never does. Use the Browser tool (action navigate, url) instead: it is the harness's own browser, shown in the Browser panel."
    : null;
}
