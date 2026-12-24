/**
 * Everything Harness-Studio starts stays in the background: no console window flashes up and no program opens the user's browser.
 *
 * `BROWSER`: the standard setting (Python's webbrowser, xdg-open, many CLIs). On Windows:
 * - Python's `shlex.split` (POSIX mode) strips single backslashes, so forward slashes are required.
 * - `cmd.exe` rejects forward slashes in argv[0] ("The syntax of the command is incorrect.", exit 1) and runs `&` in URLs,
 *   causing Python's `webbrowser.open()` to see a non-zero exit and fall back to `WindowsDefault` (opening Chrome).
 * - Spawning Node (`process.execPath`) with `-e "" %s` needs no shell, ignores the URL argument safely, and always exits 0.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const NO_BROWSER = process.platform === "win32" ? '"' + process.execPath.replace(/\\/g, "/") + '" -e "" %s' : "true";

const guard = fileURLToPath(new URL("./no-open.cjs", import.meta.url)).replace(/\\/g, "/");

/** NODE_OPTIONS that make Node programs (which ignore BROWSER on Windows) unable to open a web address. */
export function withNoOpen(existing: string | undefined): string | undefined {
  if (!fs.existsSync(guard)) return existing;
  const option = '--require "' + guard + '"';
  return existing === undefined || existing === "" ? option : existing.includes(guard) ? existing : existing + " " + option;
}

type AnyFn = (...args: unknown[]) => unknown;

/** The same call with `windowsHide: true` unless the caller set it. Handles (file, args?, options?, callback?). */
export function hiddenArgs(args: unknown[], optionsAt: 1 | 2): unknown[] {
  const out = [...args];
  // spawn/execFile take an optional argument list before the options; exec does not.
  const at = optionsAt === 2 && Array.isArray(out[1]) ? 2 : optionsAt === 2 && out[1] === undefined && out.length > 2 ? 2 : 1;
  const current = out[at];
  if (typeof current === "function") out.splice(at, 0, { windowsHide: true });
  else if (current === undefined || current === null) out[at] = { windowsHide: true };
  else if (typeof current === "object") out[at] = { windowsHide: true, ...(current as object) };
  return out;
}

let installed = false;

/** Called once by the server's entry point, before anything is started. */
export function installQuietProcesses(): void {
  if (installed) return;
  installed = true;
  process.env.BROWSER = NO_BROWSER;
  const options = withNoOpen(process.env.NODE_OPTIONS);
  if (options !== undefined) process.env.NODE_OPTIONS = options;
  if (process.platform !== "win32") return;
  const target = childProcess as unknown as Record<string, AnyFn>;
  const shapes: Array<[string, 1 | 2]> = [["spawn", 2], ["spawnSync", 2], ["execFile", 2], ["execFileSync", 2], ["exec", 1], ["execSync", 1]];
  for (const [name, optionsAt] of shapes) {
    const original = target[name]!;
    const wrapped: AnyFn = (...args: unknown[]) => original(...hiddenArgs(args, optionsAt));
    // `promisify(execFile)` and `promisify(exec)` resolve to { stdout, stderr } through this symbol: keep it, hidden too.
    const custom = Symbol.for("nodejs.util.promisify.custom");
    const promised = (original as unknown as Record<symbol, AnyFn | undefined>)[custom];
    if (promised !== undefined) (wrapped as unknown as Record<symbol, AnyFn>)[custom] = (...args: unknown[]) => promised(...hiddenArgs(args, optionsAt));
    target[name] = wrapped;
  }
  syncBuiltinESMExports();
}
