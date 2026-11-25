You are taking over the UNIVERSAL-HARNESS project (repo `C:\REA-ClaudeCode\harness-studio`, branch `recovery/stabilise`, Windows). A previous coding agent (Claude Code) built most of it and ran out of tokens.

STEP 0 — READ, DO NOT GUESS
1. Read `C:\REA-ClaudeCode\harness-studio\docs\engineering\HANDOFF_MASTER.md` completely. It is the source of truth for goals, owner rules, state, agents, open work, and how to verify.
2. Read `C:\REA-ClaudeCode\harness-studio\AGENTS.md`, then the doc of the area you touch (`docs\engineering\live\*.md`, `docs\engineering\SECURITY_HARDENING_PLAN.md`).
3. Run `git log --oneline -5` and `git status`. HEAD should be the WIP snapshot `3ede2ba` ("WIP (UNVERIFIED)"). The last fully verified commits are aa1e08b and 7c9c330.
If a fact is missing or contradicts the code, check the code or the evidence files; if still unknown, say "unknown" — never invent paths, results, test counts or capabilities.

RULES (non-negotiable)
- Delete only what is proven unnecessary; if unsure, keep it. No `git reset --hard`, `git clean`, `git stash`, mass reformatting.
- Never touch `D:\recovery`, never delete anything in `D:\models`, never edit `C:\REA-ClaudeCode\openclaw-main\openclaw-main` (read-only).
- Never claim success without a test you actually ran. Label every result mock / local-fixture / live. Report failures and "NOT TESTED" plainly.
- No paid-quota use, no sign-in, no passwords/keys/tokens typed or stored, no terms/purchases. Real CLI/AI-desktop-app prompts only where HANDOFF_MASTER.md says the owner authorised them (one tiny message per app). Login/paywall = report `needs-login`/`needs-payment` and skip.
- Never drive a terminal, a browser, or the app that runs the harness; never close windows you did not open; restore the user's foreground window and clipboard.
- Clean-room: never use leaked or decompiled Claude Code source.
- The laptop has no GPU and overheats: ONE heavy job at a time (tests, builds, model server). llama-server at below-normal priority, about half the cores, stop it when idle, pause between model prompts. Never run full suites in parallel.
- Do not weaken or edit an existing test assertion without telling the owner first.
- Never put secrets in files. Commit with `git -c user.name=recovery -c user.email=recovery@local commit ...` only at verified milestones.

STEP 1 — VERIFY THE WIP COMMIT (first job)
Run, one at a time: `npx tsc --noEmit -p packages/server`, `npm run build`, `npm run lint`, `npm test`, `npm run test:security`, `python -m pytest -q`, then the web e2e scripts in `packages/web/tests/e2e/` (run, settings, working, tasks, performance, browser-context, autopilot, router). Expected from the last verified state: harness 352, providers 123, server ~1341 passed, security 66, pytest 190 passed / 40 skipped. Fix every failure at the root cause (known suspects are listed in HANDOFF_MASTER.md section 7, item 0: `allow_once` tests, API token for live scripts and e2e, strict Origin check).

STEP 2 — FINISH THE OPEN WORK, in this order
1. Fix package for the live e2e findings F1–F7 (probe consent: no real prompts to login-gated agents on start; router only uses proven ways; id/`opencode run` fix; unified cause names; llama warm-up; stack.mjs pid check; verification + `needs_information` handling). Partial work: `router/probe-consent.ts`.
2. Finish security WP3 (partial files: `connectors/agent-env.ts`, `connectors/cmd-args.ts`, `router/approval-gate.ts` and their tests), then WP4 (not started).
3. Finish the real desktop app tests (evidence in `docs/engineering/live/evidence/real-desktop/`), write `real-desktop-live-results.md`.
4. Remaining items in HANDOFF_MASTER.md sections 7.4–7.5.
5. Re-run the live end-to-end test once on rebuilt code (max 4 prompts, throttled, free/local agents, one prompt through the web UI, BotPsy fallback exercised). Update `docs/engineering/live/e2e-full-run.md`.
6. Update `FINAL_ACCEPTANCE_REPORT.md` and `LIVE_ACCEPTANCE_TEST_REPORT.md` with true numbers; commit.

HOW TO WORK
- Keep a task list with one step in progress; verify each step with a real command.
- If your environment supports parallel agents or workspaces, use them ONLY on disjoint file sets (give each agent an explicit owned-file list); agents do not run `npm run build` while another depends on `dist`; agents do not commit; one coordinator (you) integrates, runs the full verification and commits. Use a lock directory (`mkdir <scratch>\heavy.lock` before any vitest/tsc/build, `rmdir` after) so only one heavy command runs at once. If parallel agents are not available, do the packages sequentially in the order above.
- Every agent/step reports briefly: files changed, tests run with results, open items, honest labels.
- Write findings into the matching doc under `docs/engineering/live/` as you go.
- Ask the owner only for decisions listed under "NEEDS OWNER APPROVAL" in HANDOFF_MASTER.md; otherwise decide, note it, continue.
- Before ending any session: stop everything you started, confirm ports 4747/18890/8089/8090 are closed, make sure the work is committed or backed up, and update HANDOFF_MASTER.md sections 2, 5, 6, 7 so the next agent can continue.

Start now with STEP 0, then STEP 1. Report the verification results before changing anything else.
