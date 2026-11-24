# ACP hardening and stack llama-server (live notes)

Branch recovery/stabilise. Scope: `packages/server/src/acp.ts`, `packages/server/tests/acp-fs-guard.test.ts`, a minimal export in `packages/harness`, `scripts/stack.mjs`, `scripts/stack.test.mjs`.

## 1a. ACP file access followed symlinks and junctions
- Defect before: `inside()` was lexical. Reproduced with the old function in a scratch script (temp dir, real junction `work/link -> base`): `OLD junction read: SECRET-OUTSIDE`; `OLD junction write escaped: true` (file created outside the workspace).
- Fix: `inside()` (now exported) resolves `realpath` of the target, or of the nearest existing ancestor plus the missing tail for new files; a dangling link is refused; the real path must stay inside `realpath(root)`.
- Test after: `acp-fs-guard.test.ts` "refuses a junction ..." (read, write, new file and new dir under the junction all refused, nothing created outside, normal writes still work) and "refuses a file symlink ..." (skips itself if the OS denies symlink creation; it ran on this machine only if privilege allowed, the junction test always runs). Pass.
- Status: fixed, tested. Class: security, path containment.

## 1b. ACP read/write of secret files
- Defect before: same scratch script: `OLD .env read: TOPSECRET`.
- Fix: added `sensitivePathEffect(target)` in `packages/harness/src/permissions/engine.ts` (the existing name-level rules of `isSensitiveTarget`, extracted, not duplicated; `.env.example` etc. stay allowed) and exported it from the harness index. `inside()` refuses when either the requested path or the real path is denied. harness `dist` was rebuilt with `npx tsc -p tsconfig.json` in `packages/harness` (additive export only) because the server imports the built package.
- Test after: "refuses secret files" covers `.env`, `.env.local`, `server.pem`, `deploy.key`, `id_rsa`, `.npmrc`, `.git-credentials`, `vault.enc` for read and write; `.env.example` stays readable. Pass.
- Status: fixed, tested. Class: security, secret exposure.

## 1c. THEVEL_ACP_LOG wrote raw protocol lines
- Defect before: lines were written unredacted (code read; no runtime repro).
- Fix: one `logLine()` helper passes each line through `globalRedactor.redact` BEFORE truncating (a cut could otherwise leave a token prefix), for both directions.
- Test after: "redacts secret-shaped values ..." sets `THEVEL_ACP_LOG`, makes the agent read a file holding a `sk-ant-` key and a Bearer token and write a key; the log contains `[REDACTED]` and none of the values or the key prefix. Pass.
- Status: fixed, tested. Limit: only secret shapes and registered vault values are scrubbed; free-form secrets are not recognizable.

Runs: `acp-brain`, `acp-registry`, `acp-fs-guard` 12/12 pass; `safety` + `flow-security` 18/18 pass; `npx tsc -p tsconfig.json --noEmit` in `packages/server` clean. The harness permission test suite was NOT re-run (the change there is a pure extraction).

## 2. stack.mjs starts the BotPsy llama-server
- Defect before: `stack` never started the llama-server the config's `llama-cpp` provider needs (the brain agent depends on it), `status` did not show it, `stop` could not stop it.
- Fix: `parseLlamaBaseUrl`, `isLoopbackHost`, `ensureLlama` (injected effects) exported; `startLlama` runs before the Gateway. Loopback and nothing listening: runs `openclaw-config/start-botpsy-llama-server.ps1 -Port <port>` (waits for /health), reads its pid file, records `{pid, port, match: "llama-server"}` in `stack.pids.json`. Port already listening: reused, not recorded (so `stop` leaves it). Own recorded pid alive but port not yet up: waits, never spawns a second. Non-loopback or no provider: untouched. `stop` uses the existing pid and command-line match logic, so it stops it. `status` shows a "Llama server" row; `--dry-run` prints the step; `--no-llama` skips. The file's main section is now guarded by an `isMain` check so tests can import it.
- Test after: `node --test scripts/stack.test.mjs`: 8/8 pass (parsing, loopback detection, start-once and pid record, reuse, wait-not-duplicate, stale pid, non-loopback untouched, failed start records nothing). `node scripts/stack.mjs --dry-run` prints the llama step for port 8089 parsed from the real config.
- Status: logic fixed and unit-tested. Class: reliability.

## NOT TESTED
- The real stack start/stop with the real llama-server and Gateway (ports owned by other agents; not started). The PowerShell script invocation, pid-file read (`D:\models\botpsy-0.8b\logs\llama-server.pid`, or `BOTPSY_LOG_DIR`) and `stack stop` killing it are untested live.
- `stack status` and `stack stop` were not executed.
- Mutation check of `inside()` not run; the before-evidence comes from the old function copied into a scratch script.
- Non-Windows: llama start is skipped (PowerShell script only).
