/**
 * S9 — bypass mode is never implicit: config files cannot enable it, the UI
 * requires an explicit confirmation and keeps a permanent warning banner.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { resolveRequestedMode, type ModeOrigin } from "@harness-studio/harness";
import {
  getJson,
  launchChromium,
  postJson,
  startDistUi,
  startSecurityServer,
  watchPage,
  type SecurityServer,
} from "./_helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createSession(
  server: SecurityServer,
  body: Record<string, unknown>,
): Promise<{ status: number; mode?: string; text: string }> {
  const res = await postJson(server, "/api/sessions", { workspacePath: server.workspace, ...body });
  const parsed = res.body as { mode?: string } | undefined;
  return { status: res.status, mode: parsed?.mode, text: res.text };
}

describe("S9 bypass mode", () => {
  it("only honours bypass from an explicit user origin", () => {
    const userOrigins: ModeOrigin[] = ["user", "cli", "session"];
    const configOrigins: ModeOrigin[] = ["project-settings", "user-settings"];

    for (const origin of userOrigins) {
      const decision = resolveRequestedMode("bypass", origin);
      expect(decision.mode, origin).toBe("bypass");
      expect(decision.downgraded, origin).toBe(false);
    }
    for (const origin of configOrigins) {
      const decision = resolveRequestedMode("bypass", origin);
      expect(decision.mode, origin).toBe("default");
      expect(decision.downgraded, origin).toBe(true);
      expect(decision.reason, origin).toMatch(/bypass/i);
    }
    // Every other mode is origin-independent, and an absent request is default.
    for (const origin of [...userOrigins, ...configOrigins]) {
      for (const mode of ["default", "acceptEdits", "plan"] as const) {
        expect(resolveRequestedMode(mode, origin).mode).toBe(mode);
        expect(resolveRequestedMode(mode, origin).downgraded).toBe(false);
      }
      expect(resolveRequestedMode(undefined, origin).mode).toBe("default");
      expect(resolveRequestedMode(null, origin).mode).toBe("default");
    }
  });

  it("ignores a project's mode entirely until the folder is trusted", async () => {
    const server = await startSecurityServer({
      projectSettings: { permissionMode: "acceptEdits" },
      trustProject: false,
    });
    cleanups.push(() => server.close());
    try {
      const created = await createSession(server, { title: "untrusted" });
      expect(created.status).toBe(201);
      expect(created.mode).toBe("default");
    } finally {
      await cleanups.pop()!();
    }
  });

  it("downgrades a project-settings bypass and logs the refusal", async () => {
    const server = await startSecurityServer({
      projectSettings: { permissionMode: "bypass" },
    });
    cleanups.push(() => server.close());
    try {
      const created = await createSession(server, { title: "from settings" });
      expect(created.status).toBe(201);
      expect(created.mode).toBe("default");

      const log = fs.readFileSync(server.logFile, "utf-8");
      expect(log).toMatch(/project settings requested bypass/i);
    } finally {
      await cleanups.pop()!();
    }
  });

  it("honours non-bypass project defaults but still accepts an explicit API bypass", async () => {
    const server = await startSecurityServer({
      projectSettings: { permissionMode: "acceptEdits" },
    });
    cleanups.push(() => server.close());
    try {
      const fromSettings = await createSession(server, { title: "accept edits" });
      expect(fromSettings.status).toBe(201);
      expect(fromSettings.mode).toBe("acceptEdits");

      // The UI mode toggle is a user action, so bypass is legitimate here.
      const explicit = await createSession(server, { title: "explicit bypass", mode: "bypass" });
      expect(explicit.status).toBe(201);
      expect(explicit.mode).toBe("bypass");

      const patch = await getJson(server, "/api/sessions/" + (await firstId(server)), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "bypass" }),
      });
      expect(patch.status).toBe(200);

      const invalid = await getJson(server, "/api/sessions/" + (await firstId(server)), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "root" }),
      });
      expect(invalid.status).toBe(400);
    } finally {
      await cleanups.pop()!();
    }
  });

  it("confirms in the UI, shows the bypass banner and clears it on exit", async () => {
    const server = await startSecurityServer();
    cleanups.push(() => server.close());
    const ui = await startDistUi(server.port);
    cleanups.push(() => ui.close());

    const browser = await launchChromium();
    cleanups.push(async () => {
      await browser.close();
    });

    const page = await browser.newPage();
    const watched = watchPage(page);
    await page.goto(ui.url, { waitUntil: "load" });

    const pill = page.locator('[data-testid="mode-pill"]');
    await pill.waitFor({ state: "visible", timeout: 20_000 });
    // init() auto-creates a session when the workspace is empty.
    expect(await pill.getAttribute("data-mode")).toBe("default");

    // Dismissing the confirmation must leave the mode untouched.
    const question = page.locator('[data-testid="confirm-dialog"]');
    await chooseBypass(page, pill);
    await question.waitFor({ state: "visible", timeout: 10_000 });
    expect(await question.innerText()).toMatch(/Bypass permissions/);
    expect(await question.innerText()).toMatch(/without asking/);
    expect(await pill.getAttribute("data-mode")).toBe("default");
    await page.locator('[data-testid="confirm-cancel"]').click();
    await question.waitFor({ state: "detached", timeout: 10_000 });
    expect(await pill.getAttribute("data-mode")).toBe("default");
    expect(await page.locator('[data-testid="bypass-banner"]').count()).toBe(0);

    // Accepting it switches the session and shows a persistent banner.
    await chooseBypass(page, pill);
    await page.locator('[data-testid="confirm-accept"]').click();
    await page.locator('[data-testid="mode-pill"][data-mode="bypass"]').waitFor({ timeout: 10_000 });
    const banner = page.locator('[data-testid="bypass-banner"]');
    await banner.waitFor({ state: "visible", timeout: 10_000 });
    expect(await banner.getAttribute("role")).toBe("alert");
    expect((await banner.innerText()).toLowerCase()).toContain("permission prompts are disabled");

    // Leaving bypass clears the banner immediately.
    await chooseBypass(page, pill);
    await page.locator('[data-testid="mode-pill"][data-mode="default"]').waitFor({ timeout: 10_000 });
    await banner.waitFor({ state: "detached", timeout: 10_000 });

    expect(watched.errors).toEqual([]);
  }, 120_000);
});

async function firstId(server: SecurityServer): Promise<string> {
  const res = await getJson(server, "/api/sessions");
  const body = res.body as { sessions: Array<{ id: string }> };
  return body.sessions[0]!.id;
}

/** Opens the mode menu and presses Bypass permissions' Enable (or Turn off) button. */
async function chooseBypass(page: Page, pill: ReturnType<Page["locator"]>): Promise<void> {
  await pill.click();
  await page.locator('[data-testid="mode-menu"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-testid="mode-option-bypass"]').click();
  await page.waitForTimeout(300);
}
