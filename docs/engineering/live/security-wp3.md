# Security WP3: CLI launching, approval flags, env, cmd.exe quoting, ACP

Evidence: local-fixture / mock only. No real CLI or app was prompted; nothing was built.

## Findings

| Finding | State | Where |
|---|---|---|
| F7 edit access / dangerous flags | done | `agents.ts` (edit refuses or uses the narrow flag), `router/transports.ts` `assertNoDangerousFlag` (now also `--flag=value`; `approvedArgs` for gate-approved flags) |
| F8 approval flags | done, one wiring line open | `cookbook.json` risks, `runner.ts` `approvalFlagFor`, `router/approval-gate.ts`, `context.ts` binding to the persisted `consentHighRiskApproval` (default false), `connect.ts` now saves `approvalFlags` so help-derived options survive a restart |
| F9 cmd.exe quoting | done in owned files | `connectors/cmd-args.ts`, used by `deps.ts`, `runner.ts`, `agents.ts`, `acp.ts`, `transports.ts` |
| F10 environment / discovery | done in owned files | `connectors/agent-env.ts`, `agents.ts` (`agentEnv`, trusted-folder discovery, `--help` now runs with the filtered env), `deps.ts` |
| F13 ACP permissions | done | `acp.ts` default deny and `acpPermissionChecker`, passed by `runAcp` |

## Open (files outside this package)

1. `router/cli-text.ts` (request in `once()`, about line 322): add `...(more.length > 0 ? { approvedArgs: more } : {})`. Until then a gate-approved retry with a deny-set flag (`--yes-always`, `--auto-approve`, `--approve-all`, `--no-confirm`, `--full-auto`, `--dangerously-*`, yolo) is refused by `runHeadless` with an error. It fails closed.
2. No route or UI calls `RouterSettings.setHighRiskApprovalConsent`; consent can only be set in the saved settings (`router.consentHighRiskApproval`).
3. `model-pool.ts` `textOf` (model listing and `connect.ts` help reads) still passes the whole environment and uses its own cmd quoting.
4. `router/opencode-server.ts` starts a `.cmd` with `shell: true` without `cmdQuote`.
5. `runCliAgent` (`agents.ts`) has no `fullConsent` guard; no source file calls it.
6. No product caller sets `RunContext.sandboxed`, so the connector runner applies no approval flag without consent (stricter than the plan).

## Tests (2026-11-26, local-fixture / mock)

`npx tsc --noEmit -p packages/server/tsconfig.json`: exit 0.

Passing in full: `agent-env`, `cmd-quoting`, `cli-access-flags` (one case added), `acp-permissions`, `acp-fs-guard`, `approval-options` (new), `repair-round`, `acp-registry`, `connect`, `cli-connections`, `connectors-testbed`, `agents`, `auto-agents`. No existing assertion was changed.

Last runs: 10 files with 76 passed / 4 failed, 8 files with 101 passed / 8 failed.

### Failing: caused by F10 (test files not owned, need an update)

The tests pass `FAKE_*` variables through the parent environment, which the allowlist now drops.

- `acp-brain.test.ts` (1) and `run-sandbox-wiring.test.ts` "ACP brain" (1): `FAKE_ACP_LOG`. Suggested: rename to `OPENCODE_FAKE_ACP_LOG` in the tests and `fixtures/fake-acp*.mjs` (only where the agent is `opencode`; not run).
- `run-sandbox-wiring.test.ts` "PTY agent" (1): the leftover `opencode-acp-*` sandbox of the test above (inferred).
- `cli-leftovers.test.ts` WSL (3): `FAKE_WSL_MODE` / `FAKE_WSL_LOG`. Suggested: the test's `win()` deps wrap `exec` and pass them in `opts.env`.

### Failing: attributed to the concurrent `connect.ts` work (inferred, not bisected)

- `connector-integration.test.ts` (3): `FINDER_VERSION` is 11, test expects 10; the probed way has no `plannedId`, so the login block is not stored.
- `connector-ways.test.ts` (3): same symptom. Likely cause: the block that puts `waysFromHelp(def, ...)` first for any probed agent whose id does not start with `auto-`.
