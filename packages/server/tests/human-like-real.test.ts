/**
 * The human-like last resort through the REAL Windows driver against the repo's own fixture chat page in its own throwaway Edge app window
 * (the same fixture desktop-uia.test.ts uses). Class: local fixture (a real window and the real UIA driver; NOT a real AI app).
 * It moves real focus, so it only runs when asked:
 *   HARNESS_DESKTOP_REAL=1 npx vitest run tests/human-like-real.test.ts
 * Only the Edge process tree started here (own profile) is driven or killed. Never a terminal, a browser of the user's, or the harness.
 */
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UiaDriver, type DesktopWindow } from "../src/router/desktop/index.js";
import { humanLikeAsk } from "../src/router/desktop/human-like.js";
import { edgePath, openEdgeApp, startFixtureServer, type EdgeWindow, type Fixture } from "./fixtures/desktop/fixture-chat.js";

const REAL = process.env.HARNESS_DESKTOP_REAL === "1" && process.platform === "win32" && edgePath() !== null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Edge may re-launch itself under another pid: stop every process that carries OUR throwaway profile directory (and nothing else). */
function killOwnEdge(profileDir: string): void {
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*" + profileDir.replace(/'/g, "''") + "*' } | ForEach-Object { $_.ProcessId }"], { encoding: "utf8", windowsHide: true });
    for (const pid of out.split(String.fromCharCode(10)).map((l) => l.trim()).filter((l) => l !== "" && Number.isInteger(Number(l)))) {
      try { execFileSync("taskkill", ["/PID", pid, "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ }
    }
  } catch { /* nothing to stop */ }
}

describe.skipIf(!REAL)("human-like last resort, real UIA driver, local fixture window (not a real AI app)", () => {
  let fx: Fixture;
  let edge: EdgeWindow;
  const driver = new UiaDriver({ idleMs: 120_000 });

  async function fixtureWindow(): Promise<DesktopWindow> {
    for (let i = 0; i < 40; i++) {
      const w = (await driver.listWindows({ exe: "msedge.exe" })).find((x) => x.title === "Fixture Chat" && x.visible);
      if (w !== undefined) return w;
      await sleep(500);
    }
    throw new Error("the fixture window did not appear");
  }

  beforeAll(async () => {
    fx = await startFixtureServer();
    edge = openEdgeApp("http://127.0.0.1:" + fx.port + "/");
  }, 120_000);

  afterAll(async () => {
    driver.close();
    edge.kill();
    killOwnEdge(edge.dir);
    await fx?.close();
  });

  it("answers, and records the mode honestly (background only when the foreground window never changed)", async () => {
    const win = await fixtureWindow();
    const before = await driver.foregroundInfo();
    const r = await humanLikeAsk(driver, win, "Say something short", { timing: { pollMs: 400, quietMs: 1500, replyTimeoutMs: 60_000, settleMs: 500 } });
    const after = await driver.foregroundInfo();
    expect(r.ok).toBe(true);
    expect(r.reply).toContain("Fixture reply: ok");
    expect(r.readVia).toBe("uia");
    expect(["background", "brief-foreground"]).toContain(r.mode);
    if (r.mode === "background") expect(after.hwnd).toBe(before.hwnd);
    if (r.mode === "brief-foreground") expect(r.detail).toMatch(/brought forward/);
    expect(fx.events.filter((e) => e.type === "sent").length).toBe(1);
  }, 180_000);
});
