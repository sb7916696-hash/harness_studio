/**
 * Phase 8 security gate (master §13): runs every `tests/security/*.test.ts`
 * against the BUILT packages, hence `test:security` builds first.
 *
 * Files run serially: several suites bind loopback ports, drive Chromium and
 * share the process-wide redactor, so isolation beats parallelism here.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/security/**/*.test.ts"],
    environment: "node",
    testTimeout: 90_000,
    hookTimeout: 90_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
