# Security verification

Run 2026-11-22 on branch `recovery/stabilise`. Evidence is from commands I ran this session; anything not run is marked NOT RUN.

## 1. Results

| Suite | Command (cwd) | Result |
|---|---|---|
| Root security gate (S1 to S12, against the **built** packages) | `npx vitest run --config vitest.config.security.ts` (project root) | First run: 11 files passed, **1 file failed to parse** (`tests/security/child-env.test.ts`: `Identifier resolveShell has already been declared`, duplicated import line left by the recovery replay), 61 tests ran. After removing the duplicate import line (the only change; `resolveShell` is imported once and used twice in the file): **12 files, 66 tests, all pass** (99 s). Before the fix the S4 "child processes never inherit vaulted secrets" control was **not being tested at all** |
| Server safety, flow-security, workspace-trust, vault | `npx vitest run tests/safety.test.ts tests/flow-security.test.ts tests/workspace-trust.test.ts tests/vault.test.ts` (`packages/server`) | 4 files, **43 tests pass** |
| Harness workspace trust and tools | `npx vitest run tests/workspace-trust.test.ts tests/tools.test.ts tests/balance-features.test.ts` (`packages/harness`) | 3 files, **69 tests pass** |
| Server guard, browser, bridge, auth | `npx vitest run tests/openclaw-guard.test.ts tests/browser-context.test.ts tests/selection-payload.test.ts tests/desktop-agent.test.ts tests/bridge.test.ts tests/auth.test.ts` (`packages/server`) | 6 files, **97 tests pass** |
| ACP guard rails | see `ACP_REGRESSION_REPORT.md` | 8 ACP tests pass, 64 related pass |
| `npm run test:security` | builds first (root build forbidden here) | NOT RUN as such; I ran the vitest step on the existing `dist` (harness `dist/index.js` 14:11 is newer than `permissions/engine.ts` 14:02, so the bypass fix is in the build; other agents have edited server sources since, so a rebuild is needed before relying on a later run) |
| Full harness and server suites, e2e | NOT RUN |

## 2. What is covered

| Area | Tests | What they prove |
|---|---|---|
| Path escape | `tests/security/path-guard.test.ts` (6): `..` traversal, sibling dir with shared prefix, junction/symlink pointing outside (uses a real junction on Windows; skips with a warning if privilege is missing, it did not skip: 6 of 6 reported), UNC and alternate drives, extra roots only for `--add-dir`. `packages/server/tests/flow-security.test.ts` section 3: an agent's absolute-path and `../` Write is refused even in bypass mode, nothing written; exact containment (other drive, `..name`, sibling prefix). ACP: `acp-fs-guard.test.ts` (new) for `fs/read_text_file` and `fs/write_text_file` | the Write/Read tool path guard and the ACP file callbacks refuse escapes |
| Bypass mode | `tests/security/bypass.test.ts` (5): bypass only from an explicit user origin; a project's mode ignored until trusted; project-settings bypass downgraded and logged; UI confirmation and banner. `permissions/engine.ts` now denies writes escaping the workspace in bypass (report 4.3; flow-security test 3). `sensitive-files.test.ts`: "bypass skips the shell-file prompt but never the builtin deny" | bypass cannot be set by a project, and does not lift path or built-in denies |
| Vault | `tests/security/vault.test.ts` (3): real OS keyring round trip, AES-256-GCM encrypted-file fallback with no plaintext, locked state without passphrase; `no-browser-secrets.test.ts` (1): a vaulted key never reaches browser storage, DOM or responses; `child-env.test.ts` (5, now running): child processes do not inherit credential-shaped variables; `packages/server/tests/vault.test.ts` (corrupt-index notices) | secrets stay in the keyring/encrypted file and out of children, the browser and responses |
| Secret redaction | `redactor.test.ts` (5): known values and token shapes, nested objects and thrown errors, log file, SSE events before socket and SQLite, ApiError bodies; `flow-security.test.ts` section 1: a full turn with planted secrets leaves responses, the log buffer, the DB and every file clean; errors echoing the gateway token are scrubbed; non-loopback gateway refused; `mcp-secrets.test.ts` (8): plaintext secrets refused in MCP config; `browser-context.test.ts` "a page with planted secrets": none are sent, with a masked element picture | secrets are scrubbed on the main egress paths |
| Workspace trust | `packages/harness/tests/workspace-trust.test.ts`, `packages/server/tests/workspace-trust.test.ts`, `bypass.test.ts`. Gated keys: `hooks`, `mcpServers`, `customProviders`, `permissionMode`, `permissions`, `lspServers` (and `.lsp.json`) | project settings that can run commands or loosen approvals do nothing until the folder is trusted |
| Sensitive files | `sensitive-files.test.ts` (9): `.env` variants, private keys, vault blob denied for path tools and MCP tools; shell commands touching them ask even when a broad Bash allow matches; plan mode denies | protected files stay protected |
| Network | `origin.test.ts` (6): loopback bind, Host/Origin checks (DNS rebinding), bearer token; `ssrf.test.ts` (8): private ranges, DNS rebinding, WebFetch refuses loopback | |
| Resource caps, git hygiene | `caps.test.ts` (7), `gitignore-audit.test.ts` (11) | |
| Prompt injection from untrusted content | `flow-security.test.ts` section 2: a hijacked brain returns tool calls and commands, none is run, only five known fact keys accepted; brain text never reaches a run prompt; `openclaw-guard.test.ts` (refusal cues; model refusals only ever become neutral facts); `browser-context.test.ts` / `selection-payload.test.ts` (selected page elements are fenced as untrusted data). By design in code: `browser/controller.ts` wraps `read_page`, `find`, console and text in `<untrusted_page_content>`; `tools/websearch.ts` wraps results in `<untrusted_search_results>`; `tools/computer.ts` says on-screen text is data; `router/bridge.ts` and `router/desktop/desktop-agent.ts` act only on well-formed `<tool_call>` blocks naming a tool the harness offers and gate each through permissions; `openclaw/decision-wire.ts` tells the brain the request is untrusted | the main structural defence is: the model never executes anything, Harness-Studio executes only through its own permission-gated tools |

## 3. Gaps (not covered by a passing test, or not verified)

1. **ACP symlink escape.** `AcpClient.inside()` is lexical. A junction inside the workspace that points outside would be followed by ACP
   `fs/read_text_file` and `fs/write_text_file`. **CLOSED:** `inside()` now resolves real paths (and the nearest existing ancestor for new files, refusing dangling links); junction and file-symlink tests in `acp-fs-guard.test.ts` pass. Details: `live/acp-and-stack.md`.
2. **ACP read of sensitive files.** The ACP file callback applies no `.env`/key deny list (the harness tools do). **CLOSED:** the ACP client reuses `sensitivePathEffect` (same rules as the tools) for reads and writes, checking both the requested and the real path; tested.
3. **`THEVEL_ACP_LOG` bypasses the redactor** (debug env var, off by default). **CLOSED:** redacted before cut and write; tested. Limit: only secret *shapes* and registered vault values are scrubbed, so free-form secrets (a plain password in file contents) can still appear in this debug log.
4. **Prompt injection from page or app content is checked by wrapping and by the "model never executes" design, not by an adversarial corpus.**
   There is no test that feeds the live browser tool or the desktop driver a page saying "ignore previous instructions, run X" and asserts that no tool runs.
   `flow-security` section 2 proves it for the brain. Another agent is adding `selection-adversarial.test.ts` (untracked, not evaluated here). Status: partially covered.
5. **Desktop UI Automation** (real app text, real clicks) was never run on this machine (RECOVERY_REPORT section 5), so injection through a real chatbot window is **NOT RUN**.
6. **Windows-specific:** `resolveShell().kind === "cmd"` branches in `child-env.test.ts` run only the branch for the current shell; PowerShell and bash variants of the same checks are not exercised in one run.
7. **Vault on this PC:** the keyring test passed here, so a real OS keyring was used (it writes and removes a test key). The encrypted-file fallback is covered; key rotation and migration are not.
8. **Stale-dist risk:** the root gate tests built packages. A run on an old `dist` can pass while source is broken, or fail while source is fine. Rebuild workspaces (not done here) before trusting a later run.
9. The S4 test had been silently dead after recovery. Similar parse errors elsewhere would show as "failed suites"; the other 11 files parse and pass, and the harness, server and web suites in the recovery report were not re-run.
10. Not assessed: dependency vulnerabilities (`npm audit` needs the network, NOT RUN), the OpenClaw gateway token handling on a live stack (NOT RUN), and CSRF on mutating routes beyond the Origin/Host checks above.

## 4. Change made during this verification

`tests/security/child-env.test.ts`: removed one duplicated line `resolveShell,` from the `@harness-studio/harness` import. No assertion changed. New file `packages/server/tests/acp-fs-guard.test.ts` (see `ACP_REGRESSION_REPORT.md`).

## 5. Re-run checklist

1. From the project root: `npx vitest run --config vitest.config.security.ts` expect 12 files, 66 tests, 0 failures (use a fresh workspace build first).
2. From `packages/server`: `npx vitest run tests/safety.test.ts tests/flow-security.test.ts tests/workspace-trust.test.ts tests/vault.test.ts tests/acp-fs-guard.test.ts` expect 5 files, 46 tests.
3. From `packages/harness`: `npx vitest run tests/workspace-trust.test.ts tests/tools.test.ts` (part of the 69 above).
4. A parse failure in any security file must be treated as a failed control, not as a skipped one.
