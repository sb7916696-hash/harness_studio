/**
 * A data folder that was moved or copied together with its workspace (a backup restored elsewhere, a project folder
 * relocated) keeps session rows that still name the old workspace path. The store remembers where the data lived
 * the last time the server started; when it now lives elsewhere, sessions whose workspace sat inside the old parent
 * folder follow it to the same place inside the new parent folder. Sessions of unrelated projects are untouched.
 */
import path from "node:path";

interface Db {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown; run(...a: unknown[]): unknown };
}

const norm = (p: string) => path.resolve(p).replace(/[\/]+$/, "");
const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function within(child: string, parent: string): string | null {
  const rel = path.relative(parent, child);
  if (rel === "") return "";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel;
}

/** Returns how many session rows were re-homed. Never throws. */
export function relocateSessions(store: unknown, dataDir: string, log: (level: "error" | "warn", message: string) => void = () => undefined): number {
  const db = (store as { db?: Db }).db;
  if (db === undefined || typeof db.prepare !== "function") return 0;
  try {
    db.exec("CREATE TABLE IF NOT EXISTS server_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    const now = norm(dataDir);
    const prev = (db.prepare("SELECT v FROM server_meta WHERE k = 'data_dir'").get() as { v: string } | undefined)?.v;
    db.prepare("INSERT INTO server_meta(k, v) VALUES ('data_dir', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(now);
    if (prev === undefined || same(prev, now)) return 0;
    const oldRoot = path.dirname(prev);
    const newRoot = path.dirname(now);
    let moved = 0;
    for (const row of db.prepare("SELECT id, workspace FROM sessions").all() as Array<{ id: string; workspace: string }>) {
      const rel = within(norm(row.workspace), oldRoot);
      if (rel === null) continue;
      const target = path.join(newRoot, rel);
      if (same(target, norm(row.workspace))) continue;
      db.prepare("UPDATE sessions SET workspace = ? WHERE id = ?").run(target, row.id);
      moved++;
    }
    if (moved > 0) log("warn", "data folder moved from " + prev + ": " + moved + " session(s) now point at " + newRoot);
    return moved;
  } catch (e) {
    log("warn", "could not check whether the data folder moved: " + (e as Error).message);
    return 0;
  }
}
