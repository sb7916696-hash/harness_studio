/**
 * CLIs that live only inside WSL (Windows Subsystem for Linux). Generic: no program is named here.
 *
 *  - `wslStatus`   lists the distros (`wsl -l -q`) and says honestly when wsl is missing or has no distro;
 *  - `findWslCli`  asks each distro `wsl -d <distro> --exec which <cmd>` (--exec: no shell reads the name, and the name is
 *                  validated first);
 *  - `wslTarget`   turns the hit into a normal `Target` (`wsl.exe -d <distro> --exec <linux path>`), so the usual probes
 *                  (--version / --help, read-only) and the whole way ladder (headless, ACP, local server, PTY) run through
 *                  the wrapper unchanged: every runner builds `command + baseArgs + way args`.
 *
 * Nothing here starts the program itself; only the read-only probes of the connector layer do. wsl.exe prints its list in
 * UTF-16LE (read as UTF-8 that is a NUL after every character); both that and plain text are read.
 */
import { resolveTarget } from "./resolve.js";
import type { ConnectorDeps, Target } from "./types.js";

export type WslStateId = "ok" | "not-installed" | "no-distros" | "not-applicable" | "unavailable";

export interface WslState {
  state: WslStateId;
  distros: string[];
  /** One honest sentence for the user. */
  reason: string;
}

export interface WslOptions {
  /** The wsl program; default `wsl.exe` on PATH. Tests put a fake executable here. */
  wsl?: Target;
  timeoutMs?: number;
}

const DEFAULT_WSL: Target = { command: "wsl.exe" };
/** A Linux program name or absolute path: never anything a shell would read. */
export const WSL_COMMAND_RE = /^\/?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;
const DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Helper distros of Docker Desktop are not places to run a user's CLI. */
const NOT_USER_DISTRO = /^docker-desktop(?:-data)?$/i;

/** `wsl:<cmd>` or `wsl:<distro>:<cmd>`; null when the text is not a WSL spec at all. */
export function parseWslSpec(text: string): { distro: string | null; command: string } | null {
  const m = /^wsl:(.+)$/i.exec(text.trim());
  if (m === null) return null;
  const rest = m[1]!;
  const i = rest.indexOf(":");
  if (i < 0) return { distro: null, command: rest };
  return { distro: rest.slice(0, i), command: rest.slice(i + 1) };
}

/** Why a spec is refused, or null. Checked before anything is run. */
export function wslSpecProblem(spec: { distro: string | null; command: string }): string | null {
  if (spec.distro !== null && !DISTRO_RE.test(spec.distro)) return "the distro name '" + spec.distro + "' has characters a distro name does not have";
  if (!WSL_COMMAND_RE.test(spec.command) || spec.command.includes("..")) return "the command '" + spec.command + "' must be a plain program name or a Linux path (letters, digits, . _ + - /)";
  return null;
}

/** wsl.exe writes UTF-16LE; read as UTF-8 that is every character followed by NUL. */
export function decodeWslText(s: string): string {
  // A UTF-16 byte-order mark read as UTF-8 turns into two U+FFFD.
  return s.replace(/[\uFEFF\uFFFD]/g, "").replace(/\u0000/g, "").replace(/\r/g, "");
}

export async function wslStatus(deps: ConnectorDeps, opts: WslOptions = {}): Promise<WslState> {
  if (deps.platform !== "win32") return { state: "not-applicable", distros: [], reason: "WSL exists only on Windows" };
  const wsl = opts.wsl ?? DEFAULT_WSL;
  const t = resolveTarget(wsl, deps);
  if (t.resolved === null && !/[\\/]/.test(wsl.command)) return { state: "not-installed", distros: [], reason: "wsl not installed (wsl.exe was not found on PATH)" };
  const r = await deps.exec(t.resolved ?? wsl.command, [...(wsl.baseArgs ?? []), "-l", "-q"], { timeoutMs: opts.timeoutMs ?? 8000, stdin: "close" });
  if (r.spawnError !== undefined) return { state: "not-installed", distros: [], reason: "wsl not installed (could not start wsl.exe: " + r.spawnError + ")" };
  if (r.timedOut) return { state: "unavailable", distros: [], reason: "wsl.exe did not answer `wsl -l -q` in time" };
  const out = decodeWslText(r.stdout);
  const text = (out + "\n" + decodeWslText(r.stderr)).trim();
  if (r.code !== 0) {
    if (/no installed distributions/i.test(text)) return { state: "no-distros", distros: [], reason: "wsl is present but has no Linux distribution installed" };
    if (/not installed|not enabled|optional component|not supported/i.test(text)) return { state: "not-installed", distros: [], reason: "wsl not installed (" + (text.split("\n")[0] ?? "").slice(0, 120) + ")" };
    return { state: "unavailable", distros: [], reason: "wsl answered with an error: " + (text.split("\n")[0] ?? "").slice(0, 120) };
  }
  const distros = out.split("\n").map((l) => l.trim()).filter((l) => DISTRO_RE.test(l) && !NOT_USER_DISTRO.test(l));
  if (distros.length === 0) return { state: "no-distros", distros: [], reason: "wsl is present but has no Linux distribution installed" };
  return { state: "ok", distros, reason: distros.length + " distro(s): " + distros.join(", ") };
}

/** The program as a Target that starts it inside the distro. */
export function wslTarget(distro: string, linuxPath: string, wsl: Target = DEFAULT_WSL): Target {
  return { command: wsl.command, baseArgs: [...(wsl.baseArgs ?? []), "-d", distro, "--exec", linuxPath], key: "wsl-" + distro + "-" + linuxPath.replace(/^.*\//, "") };
}

export type WslFound =
  | { found: true; distro: string; linuxPath: string; target: Target; distros: string[] }
  | { found: false; state: WslStateId | "not-in-wsl"; reason: string; distros: string[] };

/** Looks for the program in the named distro, or in every distro in order. */
export async function findWslCli(spec: { distro: string | null; command: string }, deps: ConnectorDeps, opts: WslOptions = {}): Promise<WslFound> {
  const problem = wslSpecProblem(spec);
  if (problem !== null) return { found: false, state: "unavailable", reason: problem, distros: [] };
  const st = await wslStatus(deps, opts);
  if (st.state !== "ok") return { found: false, state: st.state, reason: st.reason, distros: st.distros };
  const wsl = opts.wsl ?? DEFAULT_WSL;
  const file = resolveTarget(wsl, deps).resolved ?? wsl.command;
  const distros = spec.distro === null ? st.distros : st.distros.filter((d) => d.toLowerCase() === spec.distro!.toLowerCase());
  if (distros.length === 0) return { found: false, state: "unavailable", reason: "no WSL distro named '" + spec.distro + "' (installed: " + st.distros.join(", ") + ")", distros: st.distros };
  for (const d of distros) {
    const r = await deps.exec(file, [...(wsl.baseArgs ?? []), "-d", d, "--exec", "which", spec.command], { timeoutMs: opts.timeoutMs ?? 8000, stdin: "close" });
    const p = decodeWslText(r.stdout).split("\n").map((l) => l.trim()).find((l) => l.startsWith("/"));
    if (r.code === 0 && p !== undefined) return { found: true, distro: d, linuxPath: p, target: wslTarget(d, p, wsl), distros: st.distros };
  }
  return { found: false, state: "not-in-wsl", reason: "'" + spec.command + "' was not found in " + (spec.distro === null ? "any WSL distro (" + distros.join(", ") + ")" : "the WSL distro " + spec.distro), distros: st.distros };
}
