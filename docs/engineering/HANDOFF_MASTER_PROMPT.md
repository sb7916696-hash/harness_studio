You are taking over the UNIVERSAL-HARNESS project at C:\REA-ClaudeCode\harness-studio (branch recovery/stabilise, Windows). Claude Code built most of it and ran out of tokens.

READ FIRST, DO NOT GUESS
1. Read C:\REA-ClaudeCode\harness-studio\docs\engineering\HANDOFF_MASTER.md completely. Section 0 is the current state and overrides older state in later sections. Rules (section 3), environment (4), verification (8), working method (9) and file map (10) still apply.
2. Read C:\REA-ClaudeCode\harness-studio\AGENTS.md, then the newest section of docs\engineering\live\e2e-full-run.md.
3. Run: git log --oneline -6 ; git status. Make sure ports 4747, 18890, 8089, 8090 are free.
If something is missing or contradicts the code, check the code and evidence files. If still unknown, say "unknown". Never invent paths, results, test counts or capabilities.

RULES (non-negotiable)
- Delete only what is proven unnecessary; if unsure, keep it. No git reset --hard, git clean, git stash, or mass reformatting.
- Never touch D:\recovery (new backups under D:\recovery\backups are allowed), never delete anything in D:\models, never edit C:\REA-ClaudeCode\openclaw-main\openclaw-main.
- Never claim success without a test you ran. Label results mock / local-fixture / live. Report failures and "NOT TESTED" plainly.
- No sign-in, no typing or storing passwords/keys/tokens, no terms or purchases, no paid quota. No prompt to a login-gated agent or AI desktop app without the owner's explicit yes. Apps that already received a test message are not messaged again.
- Never drive terminals, browsers, your own app, or the harness app; never close windows you did not open; restore the foreground window and clipboard; warn the owner before any test that takes focus.
- Clean-room: never use leaked or decompiled Claude Code source.
- The laptop has no GPU and overheats: one heavy job at a time; llama-server below-normal priority, about half the cores, stopped when idle.
- Do not weaken existing test assertions without telling the owner. No secrets in files.
- Commit with: git -c user.name=recovery -c user.email=recovery@local commit ... only at verified milestones.

WHAT TO DO, in order
1. Review any uncommitted changes from the last end-to-end run; run targeted tests; commit.
2. Finish the live end-to-end re-run (max 4 prompts, free/local agents only, allowed through the consent list): verification and repair visible, ambiguous prompt asks a question, one prompt through the web UI, BotPsy fallback / warming_up, no probe prompts at start.
3. Run the full verification (section 8). Expected: harness 498, providers 123, server about 1558 passed / 31 skipped (two files can fail under load and pass alone), security 66, pytest 198 / 40 skipped, all 8 web e2e suites pass.
4. Update FINAL_ACCEPTANCE_REPORT.md and LIVE_ACCEPTANCE_TEST_REPORT.md with true numbers; commit.
5. Work through the remaining open items in section 0 point 4.

HOW TO WORK
- Keep a task list, one step in progress, verify every step with a real command.
- If parallel agents or workspaces are available, use them only on disjoint file sets with an explicit owned-file list each; share a lock directory (mkdir before any vitest/tsc/build/lint, rmdir after); sub-agents do not commit or rebuild dist while others depend on it; run a short type-check wiring pass at intervals; one coordinator verifies and commits. Otherwise work sequentially.
- Write findings into docs\engineering\live\*.md as you go.
- Ask the owner only for items under "NEEDS OWNER APPROVAL"; otherwise decide, note it, continue.
- Before ending: stop everything you started, confirm the ports are closed, commit or back up, and update section 0 of HANDOFF_MASTER.md.

Start now: do READ FIRST, then tell the owner the state you found before changing anything.
