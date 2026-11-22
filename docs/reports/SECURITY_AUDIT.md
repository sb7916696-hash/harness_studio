# SECURITY_AUDIT

Written 2026-11-16 from `docs/security-report.md` (older Phase 8 report), `docs/engineering/SESSION_ISOLATION.md`,
`docs/engineering/OPENCLAW_CLIENT.md`, `docs/vci-brain/EXISTING_BROWSER_AUDIT.md`, `docs/vci-brain/TRAINING_RESULTS.md`. This is a
document review plus the recorded test results. No security test was run for this report and there was no independent penetration test.

## Controls and where they are tested

| Area | Control | Evidence |
|---|---|---|
| Secrets | Keys only in the vault, never in files or API responses; child process environments scrubbed; log redaction | `tests/security/*` (S1 to S12). Phase 8 recorded 12 files / 65 tests passing at that time |
| Paths and network | Path guard, sensitive-file rules, origin checks, SSRF blocking | same suite |
| Browser | Metadata hosts refused; selection data redacted; page content flagged untrusted | `selection-payload.test.ts` (8), `omnibox.test.ts` (9) |
| OpenClaw client | Loopback-only unless explicitly allowed; token in the vault and never echoed; project files cannot redirect the token; brain failures fall back to rules | `openclaw-client.test.ts` (8), `openclaw-brain.test.ts` (25) |
| Isolation of external apps | New session per task; only harness-made files; the user's own sessions and history never resumed or read | `run-sandbox.test.ts` (14), `run-sandbox-wiring.test.ts` |
| Workspace trust | Project settings that can run commands or redirect keys are gated until the folder is trusted | `workspace-trust.test.ts` |
| Model output | Replies schema-validated, may only name offered candidates; protocol markers in user text cannot be forged; constrained decoding gives valid replies | `vci_brain` tests (Python suite 175 passed, recorded) |
| Agent processes | `BROWSER` set to a no-op so agents cannot open the user's browser; hidden terminal stops on sign-in and setup screens | `PROJECT_STATUS.md` |

## Known weakness, measured

Injected instructions inside a request cost the routing model about 20 points of exact match (run C: test 69.3%, security set 49.5%; level
accuracy 54% under injection). The model is not accepted, and the deterministic policy and schema checks sit behind it, but the model itself
is not robust to injection.

## Not verified

- Recorded results (Phase 8 65 tests, Python 175, server 460) were not re-run for this report; the Phase 8 count is from an older state of the repo.
- No end-to-end recovery or duplicate-execution tests exist.
- Gateway restart under load and the OpenClaw plugin's behaviour under hostile input were not tested.
- Shadow DOM and iframe content is not covered by the selection redaction (not captured at all).
- No dependency or supply-chain audit, and no third-party review.
- The Kaggle bundle contains no secrets according to the Kaggle guide; this was not scanned automatically here.
