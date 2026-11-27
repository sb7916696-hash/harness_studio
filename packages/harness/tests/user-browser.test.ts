/** The guard that keeps an agent's shell commands out of the user's own browser (tools/user-browser.ts). */
import { afterEach, describe, expect, it } from "vitest";
import os from "node:os";
import { bashTool } from "../src/tools/bash.js";
import { opensUserBrowser, userBrowserRefusal } from "../src/tools/user-browser.js";

const OPENS = [
  "start https://example.com",
  'start "" "https://example.com/a?b=1"',
  "cmd /c start https://example.com",
  "cmd //c start http://localhost:5173",
  "npm run build && start http://localhost:3000",
  'powershell -Command "Start-Process https://example.com"',
  "Start-Process 'http://127.0.0.1:8080'",
  "Start-Process chrome",
  'start "" msedge.exe',
  "Invoke-Item https://example.com",
  "explorer https://example.com",
  "explorer.exe http://localhost:3000",
  "xdg-open https://example.com",
  "open http://localhost:3000",
  "echo ok; open -a Safari https://example.com",
  "rundll32 url.dll,FileProtocolHandler https://example.com",
  "python -m webbrowser https://example.com",
  '"C:/Program Files/Google/Chrome/Application/chrome.exe" https://example.com',
  "msedge https://example.com",
];

const HARMLESS = [
  "npm start",
  "npm run start -- --url http://localhost:3000",
  "docker start web",
  "curl https://example.com",
  "git clone https://example.com/repo.git",
  'echo "start https://example.com"',
  'git commit -m "open https://example.com in the docs"',
  "start /b node server.js",
  "Start-Process node -ArgumentList server.js",
  "npx http-server -p 8080",
  "explorer .",
  "open README.md",
  "chrome --headless --dump-dom https://example.com",
  "npx playwright test --headed=false",
  "grep -r 'xdg-open' src",
  "cat chrome-notes.txt",
  "ls firefox https-notes",
];

const before = process.env.HARNESS_OWN_BROWSER;
afterEach(() => {
  if (before === undefined) delete process.env.HARNESS_OWN_BROWSER;
  else process.env.HARNESS_OWN_BROWSER = before;
});

describe("the user's own browser", () => {
  it.each(OPENS)("sees that %s would open it", (command) => {
    expect(opensUserBrowser(command)).toBe(true);
  });

  it.each(HARMLESS)("leaves %s alone", (command) => {
    expect(opensUserBrowser(command)).toBe(false);
  });

  it("is refused only where the host has its own browser", () => {
    expect(userBrowserRefusal("start https://example.com", {})).toBeNull();
    const refused = userBrowserRefusal("start https://example.com", { HARNESS_OWN_BROWSER: "1" });
    expect(refused).toContain("Browser tool");
    expect(userBrowserRefusal("npm test", { HARNESS_OWN_BROWSER: "1" })).toBeNull();
  });

  it("is refused by the Bash tool before anything runs", async () => {
    process.env.HARNESS_OWN_BROWSER = "1";
    // xdg-open does not exist on Windows, so nothing could open even if the guard failed there.
    const out = (await bashTool.execute({ command: "xdg-open http://127.0.0.1:1/" }, { workspaceRoot: os.tmpdir(), readFiles: new Map(), signal: new AbortController().signal } as never)) as { text: string; isError?: boolean };
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Not run");
  });
});
