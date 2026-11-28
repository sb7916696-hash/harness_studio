/**
 * The servers already installed on this computer (databases and the like), so a model uses them instead of hunting for Linux paths
 * or installing a second copy. Windows services only; read once in a while, names and program folders only (no arguments).
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

export interface LocalService {
  name: string;
  state: string;
  /** The folder of the service's program, when the system says. */
  folder: string | null;
}

const SERVERS = "mysql|mariadb|postgres|mongo|redis(?!t)|mssql|sqlserver|rabbitmq|elasticsearch|opensearch|memcached|nginx|apache|tomcat|docker";
const QUERY = "Get-CimInstance Win32_Service | Where-Object { $_.Name -match '(" + SERVERS + ")' } | Select-Object Name, State, PathName | ConvertTo-Json -Compress";
const FRESH_MS = 5 * 60_000;

/** The services in the query's JSON (one object or a list). */
export function parseServices(json: string): LocalService[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  return (Array.isArray(raw) ? raw : [raw]).flatMap((row) => {
    const r = row as { Name?: unknown; State?: unknown; PathName?: unknown };
    if (typeof r?.Name !== "string") return [];
    const command = typeof r.PathName === "string" ? r.PathName.trim() : "";
    const program = command.startsWith('"') ? command.slice(1, command.indexOf('"', 1)) : /^.*?\.exe/i.exec(command)?.[0] ?? "";
    return [{ name: r.Name, state: typeof r.State === "string" ? r.State.toLowerCase() : "unknown", folder: program === "" ? null : path.win32.dirname(program) }];
  });
}

/** The lines for the system prompt; empty when there is nothing to say. */
export function describeServices(services: LocalService[]): string[] {
  if (services.length === 0) return [];
  return [
    "- servers already installed as Windows services: " + services.slice(0, 12).map((s) => s.name + " (" + s.state + (s.folder !== null ? "; programs in " + s.folder + ", maybe not on PATH" : "") + ")").join(", "),
    "  Use an installed server; never install or set up a second one. Check services with `sc query <name>` (Linux tools such as service, apt-get or /etc are not here). If you need its password and were not given it, ask the user first.",
  ];
}

let cache: { at: number; services: LocalService[] } | null = null;

export function localServices(now: number = Date.now()): LocalService[] {
  // Tests never look at the machine they run on.
  if (process.platform !== "win32" || process.env.VITEST !== undefined) return [];
  if (cache !== null && now - cache.at < FRESH_MS) return cache.services;
  let services: LocalService[] = [];
  try {
    services = parseServices(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", QUERY], { encoding: "utf-8", timeout: 8_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }));
  } catch { /* the prompt goes without them */ }
  cache = { at: now, services };
  return services;
}
