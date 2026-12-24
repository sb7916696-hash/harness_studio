/**
 * Phase 9 gate: `harness doctor` must run from the packed CLI and exit 0 when
 * the required environment checks pass. Optional tooling may only warn.
 */
import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "dist", "cli.js");
let scratch = "";

afterAll(async () => {
  if (scratch) await fsp.rm(scratch, { recursive: true, force: true });
});

describe("harness doctor", () => {
  it("runs required checks and exits 0", async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "hns-doctor-"));
    const result = await execFileP(process.execPath, [cli, "doctor"], {
      cwd: scratch,
      timeout: 90_000,
      env: {
        ...process.env,
        HARNESS_DATA_DIR: path.join(scratch, "data"),
        HARNESS_NO_OPEN: "1",
      },
    });
    expect(result.stdout).toContain("Harness-Studio doctor");
    expect(result.stdout).toContain("required");
    expect(result.stdout).toMatch(/doctor: (all checks passed|passed)/);
    expect(result.stdout).not.toContain("FAIL");
  });
});
