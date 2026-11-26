# UNIVERSAL-HARNESS: Finish Plan & Gap Analysis

Date: 2026-11-26
Branch: `recovery/stabilise`
Author: Antigravity (Lead Engineer & Coordinator)

---

## 1. Gap Analysis Table (Definition of Done)

| Item | Requirement / Scope | Current Evidence | Status | Root Cause & Resolution Plan |
|---|---|---|---|---|
| **A1** | Prompt 1 Edit recovery | `e2e-full-run.md` (OpenCode ACP got 83-char `Edit` error, hung in Turn 2) | **FAIL (Fix identified)** | `edit.ts` requires prior Read. Routed models that jump straight to Edit need to handle this tool error, re-read, and re-issue Edit, or the prompt/loop must assist. Keep read-before-edit rule intact. Add regression test. |
| **A2** | Live pipeline: bug fix verified | Prompt 1 in `e2e-full-run.md` | **PARTIAL** | OpenCode ACP or Aider local endpoint runs live; files written; build/test verification runs; task completed. |
| **A3** | Live pipeline: forced failure repaired | Verification & repair loop | **LOCAL-FIXTURE / MOCK (Need LIVE)** | Exercise same-model repair round on live routed turn when initial test fails. |
| **A4** | Live pipeline: new feature | Prompt 2 in `e2e-full-run.md` | **PASS (historical)** | Re-run with current hardened code; verify task record & outcomes. |
| **A5** | Live pipeline: ambiguous request question | Prompt 3 in `e2e-full-run.md` | **PASS (logic), NEED LIVE** | F7 `needs_information` logic in `openclaw/service.ts` suspends task and asks user question. Verify live. |
| **A6** | Live pipeline: web UI turn | UI-driven prompt | **NOT TESTED LIVE** | Send prompt via web API with session cookie/token; verify event stream in web UI. |
| **A7** | Live pipeline: BotPsy fallback / `warming_up` | Cold start & offline fallback | **PASS (logic), NEED LIVE** | Exercise `warming_up` cause on cold llama-server restart, and fallback to BotPsy/rules when Qwen3.5 is down. |
| **B1** | CLI: OpenCode | `real-cli-live-results.md` | **PASS (LIVE)** | Connected over ACP (opencode/deepseek-v4.1-flash-free). |
| **B2** | CLI: Antigravity CLI (agy) | `real-cli-live-results.md` | **PASS (LIVE)** | Connected over ACP. Needs consent to receive prompts. |
| **B3** | CLI: GitHub Copilot CLI | `real-cli-live-results.md` | **PASS (LIVE)** | Connected (headless, direct file access). |
| **B4** | CLI: Mistral Vibe (headless) | `real-cli-live-results.md` | **PASS (LIVE)** | Connected (headless text via prompt file). |
| **B5** | CLI: Aider | `real-cli-live-results.md` | **PASS (LIVE)** | Connected via local endpoint injection (`uses local model`). |
| **B6** | CLI: Codex CLI | `real-cli-live-results.md` | **BLOCKED / OPEN** | Prose refusal under read-only sandbox ("cannot write"). Endpoint injection needs `-c model_providers...` deriver support. Rate-limited on OpenRouter free. |
| **B7** | CLI: Freebuff CLI | `real-cli-live-results.md` | **FAIL (Fix identified)** | Ladder failed: `--print` unknown; missing fallback to PTY/interactive-only in generic finder when headless fails. |
| **B8** | CLI: Mistral Vibe ACP | `real-cli-live-results.md` | **FAIL (Investigate)** | Empty answer over ACP: emits reasoning chunks only, message channel empty. |
| **B9** | CLIs: Login-gated (Claude Code, Gemini CLI, Auggie, iFlow, Cline) | `real-cli-live-results.md` | **BLOCKED (User action)** | Honestly reported as `needs-login`. Owner must log in or approve prompts. |
| **B10** | CLIs: Paid (Goose, Hermes, Qwen Code) | `real-cli-live-results.md` | **BLOCKED (User action)** | Honestly reported as `needs-payment` (insufficient credits). Owner must buy credits. |
| **B11** | Desktop: ChatGPT | `real-desktop-live-results.md` | **PASS (LIVE)** | Connected via background CDP DevTools port. |
| **B12** | Desktop: OpenCode desktop | `real-desktop-live-results.md` | **OPEN** | Verdict doubtful: saw stale "used today's free messages" history. Converse should distinguish top history from new reply. |
| **B13** | Desktop: Gemini desktop | `real-desktop-live-results.md` | **BLOCKED (User action) + OPEN** | Needs login. Also launcher needs `--force-renderer-accessibility` so UIA can see controls. |
| **B14** | Desktop: Freebuff desktop | `real-desktop-live-results.md` | **BLOCKED (User action)** | No open project / message box. Needs project opened in app. |
| **B15** | Desktop: Classic Win32 edit boxes | `real-desktop-live-results.md` | **OPEN** | UIA client cannot see unnamed Win32 edit controls; add window message fallback (`WM_GETTEXT`/`WM_SETTEXT`) or OCR. |
| **B16** | Desktop: Accessibility wake-up wiring | `desktop-leftovers.md` | **OPEN** | `a11y-wake.ts` created but not called from connect flow. |
| **B17** | Desktop: Human-like fallback, clipboard & OCR | `desktop-control-textbox.ts` | **LOCAL-FIXTURE** | Proved on local WPF window. Verify OCR on test screenshot. |
| **C1** | Consent UI in Web App | `RouterSection.tsx`, `LiveTab.tsx` | **PASS (MOCK / E2E)** | "Test connection" button and consent dialog exist; add UI switch for `consentHighRiskApproval`. |
| **C2** | Clarification when brain is off | `e2e-fixes.md` | **OPEN** | Rule router should support asking clarifying question on ambiguous intent even if brain is offline. |
| **C3** | DevTools port exposure | `security-wp4.md` | **PASS** | Random port 20000-59999, closed on server exit, no wildcard origins. |
| **C4** | WSL support | `cli-leftovers.md` | **LOCAL-FIXTURE** | Tested with fake WSL. Check if real WSL is present on machine. |
| **D1** | Own-model dataset export | `session/rlvr-export.ts` | **PASS (Code), DATA LOW** | Dataset exporter runs cleanly; format aligns with eval set. Document data counts honestly. |
| **E1** | Quality Gate (Build/Lint/Tests/Pytest/E2E) | Latest run | **PASS (100%)** | 2,444 automated tests passing (498 harness, 123 providers, 1559 server, 66 security, 198 pytest, 8/8 web e2e). |
| **F1** | Fresh user check | Clean data directory start | **PENDING** | Start from empty temp data folder; verify UI, router selection, README. |
| **G1** | Acceptance reports & handoff | Acceptance docs | **PASS** | Updated to latest verified numbers. |

---

## 2. Finish Plan: Execution Phases

### Phase 1: Code Fixes & Wiring (Sequential / Parallel)
1. **Fix Freebuff CLI connection:** In connector finder / planner, when headless `--print` or text mode fails, fall back to interactive / PTY mode so Freebuff is offered as `INTERACTIVE-ONLY` or PTY rather than failing unhandled.
2. **Fix Chromium accessibility flag in desktop launcher:** In `router/desktop/cdp-launch.ts` / `heuristics.ts`, ensure Chromium apps (like Gemini desktop) receive `--force-renderer-accessibility` when launched.
3. **Wire Accessibility Wake-up:** In `router/desktop/inspect.ts` and `desktop-agent.ts`, call `ensureA11yAwake()` when inspecting or connecting to windows.
4. **Clarification on Ambiguous Requests when Brain is Offline:** In `router/router.ts` rule-based fallback, check if intent is explicitly ambiguous and ask clarification rather than guessing.
5. **Add High-Risk Consent Switch to Web UI:** In `packages/web/src/components/RouterSection.tsx`, add a toggle for `router.consentHighRiskApproval` mapped to `PUT /api/router/settings`.
6. **Prompt 1 Edit Recovery:** In `session/manager.ts` or `session/verify-turn.ts`, ensure when an agent tool call `Edit` returns an error (such as needing a prior Read), the agent prompt loop feeds the file text or advises `Read <path>` so the agent immediately succeeds on retry.
7. **Verify Win32 Edit Box & Human-like OCR:** Enhance `reply-readers.ts` / `human-like.ts` to handle classic Win32 controls and verify OCR reading.

### Phase 2: Live Verification & Pipeline Re-Run
1. Start llama-server throttled (`-t 4`, BelowNormal, Qwen3.5 4B).
2. Start OpenClaw Gateway.
3. Execute live pipeline re-run:
   - Bug fix turn with OpenCode ACP / Aider local endpoint.
   - Forced failure test -> repair round verified.
   - Ambiguous prompt -> asks question in chat.
   - Web UI prompt.
   - BotPsy fallback / `warming_up`.
4. Run Real CLI & Desktop live validation on approved agents.

### Phase 3: Fresh User Check & Own-Model Groundwork
1. Run RLVR dataset export script (`scripts/rlvr/export.ts`); verify exported rows match `model_eval` schema; record statistics in `docs/engineering/RLVR_READINESS.md`.
2. Perform fresh-user clean data directory test: launch server with `--data-dir <temp>`, verify health, UI, model picker row.

### Phase 4: Final Quality Gate & Documentation Sign-off
1. Run full verification sequence (tsc, build, lint, vitest, security, pytest, web e2e).
2. Update `FINAL_ACCEPTANCE_REPORT.md`, `LIVE_ACCEPTANCE_TEST_REPORT.md`, and `HANDOFF_MASTER.md`.
3. Final milestone commit.
