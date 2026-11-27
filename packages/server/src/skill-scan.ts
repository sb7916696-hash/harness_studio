/**
 * The installed-skill scan, off the server's main thread. Hundreds of skills take seconds to read the first time, and every
 * screen load asks for them: on the main thread that froze all requests. One worker is kept, so its record of skills already
 * read (harness skills.ts) makes later scans quick. Without the built worker file (tests run from source), the scan is inline.
 */
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { scanSkillCatalog, type SkillRootSpec } from "@harness-studio/harness";

export type SkillScan = ReturnType<typeof scanSkillCatalog>;

const WORKER = new URL("./skill-scan-worker.js", import.meta.url);
/** A worker that has not answered by now is given up on. */
const LIMIT_MS = 60_000;

let worker: Worker | null = null;
let sequence = 0;
const waiting = new Map<number, (result: SkillScan | null) => void>();

function drop(): void {
  const old = worker;
  worker = null;
  for (const done of waiting.values()) done(null);
  waiting.clear();
  void old?.terminate();
}

function running(): Worker {
  if (worker !== null) return worker;
  const w = new Worker(WORKER);
  w.on("message", (m: { id: number; result: SkillScan | null }) => {
    waiting.get(m.id)?.(m.result);
    waiting.delete(m.id);
    // An idle worker never keeps the server from ending.
    if (waiting.size === 0) w.unref();
  });
  w.on("error", () => (worker === w ? drop() : undefined));
  w.on("exit", () => (worker === w ? drop() : undefined));
  worker = w;
  return w;
}

export async function scanSkills(roots: SkillRootSpec[]): Promise<SkillScan> {
  if (!fs.existsSync(WORKER)) return scanSkillCatalog(roots);
  const id = ++sequence;
  const result = await new Promise<SkillScan | null>((resolve) => {
    const timer = setTimeout(() => drop(), LIMIT_MS);
    timer.unref();
    waiting.set(id, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    try {
      const w = running();
      w.ref();
      w.postMessage({ id, roots });
    } catch {
      drop();
    }
  });
  return result ?? scanSkillCatalog(roots);
}
