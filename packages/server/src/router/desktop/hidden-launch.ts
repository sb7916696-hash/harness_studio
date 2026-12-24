/**
 * Apps Harness-Studio opens for a prompt stay out of sight: their windows are hidden as soon as they appear and the user's window keeps
 * the focus. Only programs Harness-Studio started are touched. HARNESS_SHOW_APPS=1 shows them.
 */
import type { DesktopDriver } from "./driver.js";

/** A hidden Chromium window keeps working at full speed. */
export const BACKGROUND_ARGS = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-features=CalculateNativeWinOcclusion"];

export const appsHidden = (env: NodeJS.ProcessEnv = process.env): boolean => env["HARNESS_SHOW_APPS"] !== "1";

/** How long the windows of a started program are watched for (a splash screen, then the main window, on a busy computer). */
const VEIL_MS = 60_000;

/** Hides the started program's windows, waiting for them to appear and looking once more for late ones (splash, then main). */
export async function hideStarted(driver: DesktopDriver, pid: number, restore: number | undefined, opts: { waitMs?: number; pollMs?: number; behind?: boolean } = {}): Promise<number> {
  // The driver can keep every window the program will show out of sight by itself, from its first moment: nothing to wait for.
  if (driver.veilWindows !== undefined) return (await driver.veilWindows([pid], restore, VEIL_MS).catch(() => ({ hidden: 0 }))).hidden;
  if (driver.hideWindows === undefined) return 0;
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, opts.pollMs ?? 500));
  const deadline = Date.now() + (opts.waitMs ?? 12_000);
  let total = 0;
  let quiet = 0;
  while (Date.now() < deadline && quiet < 4) {
    // `behind`: kept below the other windows instead (an app read through accessibility draws nothing while hidden).
    const { hidden } = await driver.hideWindows([pid], restore, ...(opts.behind === true ? [{ behind: true }] as const : [])).catch(() => ({ hidden: 0 }));
    total += hidden;
    // Done once something was hidden and a few more looks found it still gone or hidden again.
    quiet = total > 0 ? quiet + 1 : 0;
    await pause();
  }
  return total;
}
