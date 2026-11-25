import path from "node:path";
import type { ConnectorDeps, ResolvedTarget, Target } from "./types.js";

/** PATH + PATHEXT resolution that also classifies shims and App Execution Aliases (0-byte reparse points under WindowsApps). */
export function resolveTarget(t: Target, deps: ConnectorDeps): ResolvedTarget {
  const notes: string[] = [];
  const win = deps.platform === "win32";
  const sep = win ? ";" : ":";
  const exts = win ? (deps.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase()) : [""];
  const hasPath = /[\\/]/.test(t.command);
  const dirs = hasPath ? [""] : (deps.env["PATH"] ?? deps.env["Path"] ?? "").split(sep).filter((d) => d !== "");
  let found: string | null = null;
  outer: for (const d of dirs) {
    const base = d === "" ? t.command : path.join(d, t.command);
    const names = win && path.extname(base) === "" ? exts.map((e) => base + e) : [base];
    if (win && path.extname(base) !== "") names.push(...exts.map((e) => base + e));
    if (!win) names.push(base);
    for (const n of names) {
      if (deps.fs.exists(n)) {
        found = n;
        break outer;
      }
    }
  }
  let kind: ResolvedTarget["kind"] = "unknown";
  if (found !== null) {
    const ext = path.extname(found).toLowerCase();
    if (ext === ".cmd" || ext === ".bat") kind = "cmd-shim";
    else if (ext === ".ps1") kind = "ps1-shim";
    else if (ext === ".exe" || ext === ".com") kind = "exe";
    else kind = "script";
    if (kind === "exe" && /windowsapps/i.test(found) && deps.fs.size(found) === 0) {
      kind = "app-execution-alias";
      notes.push("0-byte App Execution Alias: starts only when the packaged app is installed and may open the Store instead");
    }
    if (kind === "cmd-shim") notes.push("spawn through cmd.exe /c; prompts with & | % ^ \" must not be passed inline");
    if (kind === "ps1-shim") notes.push("needs powershell -File; execution policy may block");
  } else notes.push(hasPath ? "path does not exist" : "not found on PATH");
  return { ...t, resolved: found, kind, notes };
}
