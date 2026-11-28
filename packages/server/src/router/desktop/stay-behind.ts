/**
 * Some apps bring their own window forward when one of their controls is used, even though nothing asked for the focus. For apps
 * kept in the background, the window the user was in gets the focus back right after such an action, and the app goes below the
 * others again. A DevTools page never raises its window, so it is left alone.
 */
import { isCdpWindow } from "./cdp-driver.js";
import type { DesktopDriver, DesktopWindow, ForegroundInfo } from "./driver.js";

/** The actions on a window that can make its app come forward (each takes the window first). */
const ACTS = new Set<string | symbol>(["insert", "invoke", "expand"]);
/** An app takes a moment to raise itself. */
const LOOK_AFTER_MS = [60, 400];

export function keepingBehind(driver: DesktopDriver, opts: { waits?: number[] } = {}): DesktopDriver {
  const giveBack = async (win: DesktopWindow, user: ForegroundInfo): Promise<void> => {
    for (const wait of opts.waits ?? LOOK_AFTER_MS) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      const now = await driver.foregroundInfo().catch(() => undefined);
      if (now?.pid === win.pid) await driver.hideWindows?.([win.pid], user.hwnd, { behind: true }).catch(() => undefined);
    }
  };
  return new Proxy(driver, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const call = (value as (...a: unknown[]) => unknown).bind(target);
      if (!ACTS.has(prop)) return call;
      return async (...args: unknown[]) => {
        const win = args[0] as DesktopWindow;
        const user = isCdpWindow(win) || target.hideWindows === undefined ? undefined : await target.foregroundInfo().catch(() => undefined);
        try {
          return await call(...args);
        } finally {
          // Only when the user was somewhere else: someone working in that app keeps it.
          if (user !== undefined && user.hwnd !== 0 && user.pid !== win.pid) await giveBack(win, user);
        }
      };
    },
  });
}
