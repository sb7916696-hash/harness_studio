/** Apps Harness-Studio opens stay out of sight. Fake driver (mock); the real hiding was checked on a throwaway browser window. */
import { describe, expect, it } from "vitest";
import type { DesktopDriver } from "../src/router/desktop/driver.js";
import { appsHidden, BACKGROUND_ARGS, hideStarted } from "../src/router/desktop/hidden-launch.js";
import { keepingBehind } from "../src/router/desktop/stay-behind.js";

const driver = (answers: number[]) => {
  const calls: Array<{ pids: number[]; restore: number | undefined }> = [];
  const fake = {
    hideWindows: async (pids: number[], restore?: number) => {
      calls.push({ pids, restore });
      return { hidden: answers.shift() ?? 0 };
    },
  } as unknown as DesktopDriver;
  return { fake, calls };
};

describe("hidden apps", () => {
  it("waits for the window, hides it and the late ones, and gives the focus back", async () => {
    const { fake, calls } = driver([0, 0, 1, 1]);
    expect(await hideStarted(fake, 42, 7, { pollMs: 5, waitMs: 2000 })).toBe(2);
    expect(calls.length).toBeGreaterThanOrEqual(6);
    expect(calls[0]).toEqual({ pids: [42], restore: 7 });
  });

  it("gives up after the wait when no window appears, and survives a driver that cannot hide", async () => {
    const { fake } = driver([]);
    expect(await hideStarted(fake, 42, undefined, { pollMs: 5, waitMs: 40 })).toBe(0);
    expect(await hideStarted({} as DesktopDriver, 42, undefined)).toBe(0);
  });

  it("is on unless the user asks to see the apps, and keeps hidden pages running", () => {
    expect(appsHidden({})).toBe(true);
    expect(appsHidden({ HARNESS_SHOW_APPS: "1" })).toBe(false);
    expect(BACKGROUND_ARGS).toContain("--disable-renderer-backgrounding");
  });
});

describe("an app that raises its own window", () => {
  const win = { hwnd: 5, pid: 42 } as never;
  const make = (raises: boolean) => {
    let front = { hwnd: 1, pid: 7, exe: "editor" };
    const back: unknown[] = [];
    const fake = {
      foregroundInfo: async () => front,
      invoke: async () => { if (raises) front = { hwnd: 5, pid: 42, exe: "app" }; return "ok"; },
      hideWindows: async (pids: number[], restore?: number, opts?: { behind?: boolean }) => { back.push([pids, restore, opts]); front = { hwnd: 1, pid: 7, exe: "editor" }; return { hidden: 1 }; },
    } as unknown as DesktopDriver;
    return { driver: keepingBehind(fake, { waits: [1, 1] }), back };
  };

  it("is put back below, and the user's window gets the focus again", async () => {
    const { driver, back } = make(true);
    expect(await driver.invoke(win, 1, "x")).toBe("ok");
    expect(back).toEqual([[[42], 1, { behind: true }]]);
  });

  it("is left alone when it stays where it was", async () => {
    const { driver, back } = make(false);
    await driver.invoke(win, 1, "x");
    expect(back).toEqual([]);
  });
});
