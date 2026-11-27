/** The worker side of skill-scan.ts. */
import { parentPort } from "node:worker_threads";
import { scanSkillCatalog, type SkillRootSpec } from "@harness-studio/harness";

parentPort?.on("message", (m: { id: number; roots: SkillRootSpec[] }) => {
  let result: ReturnType<typeof scanSkillCatalog> | null = null;
  try {
    result = scanSkillCatalog(m.roots);
  } catch { /* the caller scans inline and reports what goes wrong */ }
  parentPort?.postMessage({ id: m.id, result });
});
