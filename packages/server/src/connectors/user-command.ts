/**
 * Validation of a command the user types by hand (POST /api/router/connections/command). Nothing is started here: the text is
 * checked, a bare name is looked up on PATH, a full path must be an existing file, `wsl:...` is parsed. The answer is either the
 * normalised command with how it was understood, or one clear sentence saying what is wrong.
 *
 * Names versus paths: a bare name (`mytool`) is found on PATH; a full path (`C:\tools\mytool.exe`, `/usr/bin/mytool`) is used as it
 * is when the file exists; a relative path (`.\mytool`, `bin/mytool`) is refused because it would depend on the server's folder;
 * a line with arguments (`mytool --flag`) is refused because the connector layer adds the arguments itself.
 */
import fs from "node:fs";
import path from "node:path";
import { parseWslSpec, wslSpecProblem } from "./wsl.js";
import { resolveTarget } from "./resolve.js";
import type { ConnectorDeps } from "./types.js";

export type UserCommand =
  | { ok: true; kind: "name" | "path"; command: string; resolved: string }
  | { ok: true; kind: "wsl"; command: string; wsl: { distro: string | null; command: string } }
  | { ok: false; error: string };

const BARE_NAME = /^[A-Za-z0-9._+-]+$/;
/** Characters a shell or cmd.exe would act on, quotes, and control characters. */
const SHELL_CHARS = /[\u0000-\u001f"'`$&|<>^%!;*?(){}\[\]]/;
const isAbs = (c: string): boolean => path.win32.isAbsolute(c) || path.posix.isAbsolute(c);

export interface UserCommandIo {
  /** True when the path is an existing regular file. */
  isFile(p: string): boolean;
}

export const realUserCommandIo: UserCommandIo = {
  isFile: (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
};

export function validateUserCommand(input: unknown, deps: ConnectorDeps, io: UserCommandIo = realUserCommandIo): UserCommand {
  if (typeof input !== "string") return { ok: false, error: "the command must be text" };
  const command = input.trim();
  if (command === "") return { ok: false, error: "the command is empty" };
  if (command.length > 260) return { ok: false, error: "the command is longer than 260 characters" };
  const wsl = parseWslSpec(command);
  if (wsl !== null) {
    const problem = wslSpecProblem(wsl);
    return problem === null ? { ok: true, kind: "wsl", command, wsl } : { ok: false, error: problem };
  }
  if (SHELL_CHARS.test(command)) return { ok: false, error: "the command has quotes, control or shell characters; give only the program's name or its full path" };
  if (/\.\.([\\/]|$)|(^|[\\/])\.\.$/.test(command)) return { ok: false, error: "a command path may not contain '..'" };
  if (isAbs(command)) {
    if (!io.isFile(command)) return { ok: false, error: "no file at '" + command + "' (a full path must point to the program file itself, not to a folder)" };
    return { ok: true, kind: "path", command, resolved: command };
  }
  if (/[\\/]/.test(command) || /^[A-Za-z]:/.test(command)) return { ok: false, error: "'" + command + "' is a relative path; give the full path, or just the program's name if it is on PATH" };
  if (/\s/.test(command)) return { ok: false, error: "'" + command + "' has a space: give the program only (no arguments); Harness-Studio finds the arguments from its --help" };
  if (!BARE_NAME.test(command)) return { ok: false, error: "'" + command + "' is not a program name (letters, digits, . _ + - only)" };
  const t = resolveTarget({ command }, deps);
  if (t.resolved === null) return { ok: false, error: "'" + command + "' was not found on PATH" + (deps.platform === "win32" ? " (use wsl:" + command + " for a program that exists only inside WSL)" : "") };
  return { ok: true, kind: "name", command, resolved: t.resolved };
}
