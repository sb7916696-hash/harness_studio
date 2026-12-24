# Harness-Studio — master handoff (written 2026-11-26)

Purpose of this file: let a new coding agent (the owner is moving from Claude Code to Antigravity because of token limits) continue the project without guessing. Everything here comes from the work done and the reports in this repo. Where something is not verified, it says so. When this file and the code disagree, trust the code and the evidence files, then fix this file.

Project root: `C:\REA-ClaudeCode\harness-studio` (git branch `recovery/stabilise`). Windows 11, PowerShell/Git Bash. The owner is `sb791` (do not copy personal data into any external service).

---------------------------------------------------------------------------
## 0h. 2026-11-28 afternoon: never stop; a big project built through the UI (newest)

LIVE: a library app (Node only: server, page, 4 test files) was built through the harness UI on the Universal Router with
OpenCode as the model. `npm test` 29/29, health and API checked independently. A follow-up task then ended cleanly with a
correct summary. Each run's faults and fixes: `docs/engineering/live/E2E_LOG_2026-11-28.md` (12 entries).

* A stuck model is replaced instead of the turn ending (repeated failing call, unreadable commands, work left after 3
  reminders, a broken stream): `AgentLoop.moveOn` -> `RouterAdapter.moveOn`. The router waits up to 3 min (3 times) for a
  resting model when none is free.
* The harness's reminders are never treated as the user's message. Commands merely quoted by a model, repeats, the prompt's
  own example and "..." never run (this had re-run old commands). Commands that would end every Node process are refused.
* Setting `router.desktopRestart` (Routing > Autopilot, off by default): a running app that cannot be driven is asked to close,
  ended if it stays, and started with its developer port; an app that quits on the port is not closed for it again. Turned ON
  for this owner on request, with the Antigravity desktop app switched off so the editor in use is never closed.
* Freebuff 0.0.206 exits (code 1) when given `--remote-debugging-port`. Deliberate on its side: not patched or bypassed.

OPEN: 35 to 60 s per step with command-line apps and one file per step (OpenCode ignores the request for several); the model's
own rambling can show in the chat; MCP servers in the settings time out at start-up; parallel agents on request not built;
Windows and Playwright MCP are not loaded in the tester's session (built-in browser used instead).

## 0g. 2026-11-28 midday: why the owner's own task was slow and kept stopping

Read from the owner's chat `ses_f62c` (C:\\TEST) in `~/.harness/data/harness.db` (read only).

CAUSES AND FIXES (unit tests, plus a replay of the real messages through the new code; NOT yet run live with a real model):
* Turns ended on a command written as text (3x): `harness/loop/text-commands.ts` runs complete commands at the end of a reply as
  tool calls; an unreadable one, an announced-but-undone step, or open todos send the model back (3 times at most).
* "What do you mean?" on follow-ups (2x) and a follow-up treated as small talk with NO tools: small talk must be the whole
  message; in work under way no clarifying question is asked and a short message keeps the task's difficulty.
* Step limit 60 hit: now 200 for sessions.
* 2.5 minutes lost opening Freebuff first: an app still to be opened gets no time-window priority; an unreadable app is left
  alone 6 h; apps with steps over a minute lose points (agy took 3 to 6 minutes per step).
* 35 minutes on MySQL (Linux paths, a second server, a winget upgrade): the system prompt now lists installed server services
  and says to ask for a missing password (`context/local-services.ts`).
* Freebuff 0.0.206 can take over a minute to open its developer port here: wait is 150 s, a slow start no longer gets a second
  plain copy beside it, and the harness's own plain copy is ended before a start with the port; a program that exited is given
  30 s more, not the full wait. LIVE: still NOT connected. Since the 0.0.206 update no start has opened the port (the started
  process exits) and Windows accessibility shows 1 control, so neither generic way can drive it. Not something to force.

OPEN: in bypass mode an installer ran with licence agreements accepted without asking (owner to decide whether installs should
ask); desktop apps and each agent's MCP servers stay running and use about 2 GB (1.4 GB free of 16); MCP servers in settings
time out at start (github token missing; vercel, postman, supabase).

## 0f. 2026-11-28 morning: the open items of 0e (supersedes 0e where they differ)

All live runs went through the harness and the local OpenClaw brain; Claude models stayed blocked.

LIVE PASS (build + independent `npm test`): opencode-desktop (website; the app was moved from `C:\` to the harness's folder
first, and left that folder empty), gemini-app (application). Mode picking, live in Freebuff's own new chat (nothing sent):
Build for a build request, Plan when a plan was asked for, then put back.

SAFETY (found in live windows, fixed, covered by tests):
* An app that shows a project path by its message box is moved to the harness's folder before anything is typed, else nothing
  is sent (`router/desktop/own-project.ts`: list entry, else "Add project" and the folder box). A chat of an app that works on
  files remembers its folder; one made elsewhere is not continued.
* In an app that lists "New chat in <project>", only the harness's own project's control is used (also when it only shows on
  hover); never a user's project, never the plain "New chat", no shortcut.
* The app assistant no longer presses a window's own Close button (it had put Gemini away).
* A tab that only opens a page ("Skills", "History") is never taken for a mode (the model had picked "Skills").

ALSO:
* A window Windows will not bring forward is talked to through its controls (value + send button, no key, no focus change);
  where that is impossible the focus refusal is reported. New-chat, assistant and mode presses need no focus. Mock tests only:
  no live run was refused focus afterwards.
* Smaller judgments (unknown app, mode, button) go through OpenClaw (`llm-task` tool, brain agent, local model, cost 0; 4 to
  10 s against 2 to 4 s direct) with the direct call as fallback. `openclaw.template.json5` enables it; a config generated
  earlier is never overwritten, so add the `llm-task` entry and tool there by hand. Do not name a model in its config: the
  Gateway refuses a plugin that overrides the model. This machine's config was edited (copy: `openclaw.json.before-llm-task`).
* Ranking: for hard tasks benchmark points count (`levels.ts` qualityPoints) and the direct-model bonus is smaller.
* Shipped score snapshot: only LMArena, Epoch AI (CC BY 4.0), Aider and BFCL (Apache-2.0), 921 scores. swe-bench.github.io is
  CC BY-NC 4.0 and livebench.github.io states no licence: fetched by each installation, not shipped. THIRD_PARTY_NOTICES.md.
* A full automatic benchmark refresh was watched inside the app: 13 sources refreshed, 2 empty at the source (OpenRouter).
* Closing the built-in browser is bounded (15 s); the browser-context test fixture drops open connections.

OPEN:
1. Freebuff: answers "out of date". It started downloading 0.0.206 by itself during a harness run; the harness closed it. The
   owner has to open Freebuff once, let the update finish, then rerun.
2. Setup and fixed paths: deferred by the owner. Nothing tried on a new machine.
3. The router chooses model, effort and mode where an app shows them; tools and attachments are not chosen per prompt.

## 0e. 2026-11-28 night: benchmarks, unknown apps, app modes, UI

* Benchmarks: the autopilot is now scheduled from `start.ts` (it never was): public scores on first start and every 24 h, a
  failed fetch retried after 1 h; `benchmarks/snapshot.json` (openly licensed sources only, `scripts/benchmarks-snapshot.mjs`;
  re-check each source's terms before publishing) scores models offline; effort suffixes ("-high") match; benchmark score breaks
  ties between equal policy scores; the model list shows the score or "(no score)". OpenRouter's coding and agentic indices are
  empty at the source. Coverage on this machine: 363 of 688 model names.
* Autopilot on start and timer leaves desktop windows alone (Run now connects them).
* Unknown AI desktop apps: judged by the local model from name and file description (`router/desktop/discovered.ts`, verdicts in
  `<data>/app-judgments.json`), listed as `found-*`, OFF until the user switches them on.
* App modes: the local model picks a radio-group mode by the message box (`router/desktop/mode-choice.ts`); planning and
  self-running modes only when the request names them. Mock tests only: no live app run switched a mode.
* UI: screen no longer waits for the command catalog; skill scan cached and run in a worker (requests had frozen 3 to 7 s);
  replies rendered as Markdown; compaction summary no longer shown as a user message; phone-width layout; score labels.
* MCP: `playwright` and `windows-mcp` (shell, registry, file and process tools excluded, telemetry off) added to the owner's
  Claude Code user config.
* Live through the harness and the local model after these changes: antigravity-cli application PASS (a busy model was replaced
  by another), opencode website PASS (needed a parser fix: a command closed with the model's own markup is now read).
  opencode-desktop website NOT PASSED: fixed on the way (a busy chat gets a new one; pickers are never pressed as Send; an app
  that has the message gets 30 s to empty its box), last run could not bring the window forward while the owner was working.
* OPEN: opencode-desktop opens whatever project was last used (seen: `C:\`), not the harness's own; its switcher is named after
  the project, so the app assistant does not recognise it. gemini-app and freebuff were not rerun (focus; update needed).
* Deferred by the owner: install-time setup and removal of fixed paths (`D:\models`, `C:\REA-ClaudeCode\openclaw-main`).
  OpenClaw 2026.11.3 is published on npm and exports `plugin-sdk/decisions` (not yet tried with the plugin).

## 0d. 2026-11-27 late night: non-passing apps retried and fixed (supersedes 0c where they differ)

Error log with causes and fixes: `docs/engineering/live/ERROR_LOG_2026-11-27.md`. All runs went through the harness and the local
OpenClaw brain.

NEW LIVE PASS (build + independent `npm test`): antigravity-cli (website and application, Gemini 4 Hydrogen); gemini-app desktop
(website). Passed before: opencode (website, application), opencode-desktop, copilot-cli and auto-vibe (`--allow-edit` only).

Built: Claude models blocked by default (`router/blocked-models.ts`, HARNESS_BLOCKED_MODELS replaces the list); no program the
harness starts can open a web address (`no-open.cjs`); desktop apps get 60 s to load; app assistant presses through an app's own
screens, opens the harness's own project (`~/.harness/app-projects/<app>`, was `~/Harness-Studio/app-history`) and answers the
folder box, never sign-in, payment, agreement, removal or "locate" buttons; starter programs resolved to the real one; Windows UI
Automation key presses fixed (`[uint16]`); grey hint text told apart from typed text; code replies read through the app's Copy
button; combo-box message boxes; a fresh answer lifts a sign-in rest.

OPEN:
1. freebuff desktop: reaches its message box, then answers "out of date". The owner has to update the app; then rerun.
2. gemini-app: needs its window in front for a few seconds. Windows refused twice while the owner was using another window, so
   the application task did not run. Background sending (value + send button) cannot yet tell its hint text from a draft.
3. The router chooses model and effort per prompt where an app lists them; other app functions (modes such as Gemini "Task" or
   Freebuff "Plan", tools, attachments) are not chosen per prompt.
4. antigravity-cli: one early `Authentication required` over ACP, not reproduced.
5. Not retried: sign-in (codex, claude-code, gemini-cli, auggie, iflow, freebuff CLI), no credit (qwen-code, goose, ChatGPT
   desktop), claw not installed, aider needs direct-edit permission.

## 0c. 2026-11-27 night: all remaining apps tested through the OpenClaw brain

LIVE website build + independent check PASS: opencode (CLI), opencode-desktop, copilot-cli and auto-vibe (the last two only with `--allow-edit`, owner approved for the temporary test folder; in normal use they need the per-app direct-edit switch). Application task also passed for opencode.
Not passed: antigravity-cli (gemini keeps asking to approve a plan because ACP puts it in plan mode; the guard now catches it and falls back, which picked Claude Opus inside Antigravity and timed out: OPEN, choose a non-plan read-only mode; owner does not want Claude models used in tests); aider (acting way only, direct edit not approved for it); codex, claude-code, gemini-cli, auggie, iflow, freebuff CLI (not signed in); qwen-code, goose, ChatGPT desktop (no credit); freebuff desktop (no message box); gemini-app (ignores the DevTools flag; needs sign-in); cat-claw-code-agent (not installed).

## 0b. 2026-11-27 evening (newest)

LIVE through OpenClaw (Qwen 3.5 4B brain, `scripts/live/build-project.mjs`, which now requires the brain unless --no-brain): OpenCode CLI website PASS with one repair round (brain 2 decisions, 0 fallbacks, 176 s); OpenCode desktop website PASS (opened by the harness, about 416 s); OpenCode CLI application PASS (earlier, rule routing); ChatGPT needs-payment. Desktop apps Harness-Studio starts are now hidden (`router/desktop/hidden-launch.ts`, HARNESS_SHOW_APPS=1 shows them; hiding verified on a throwaway Chrome fixture; not watched on a real AI app). Remaining features built (lazy loading, history folder, loading states, browser, auto-connect switch). Verification: lint, harness 537, providers 123, server 1630/31 skipped, security 66, e2e run/desktop/router/autopilot/remaining-features (others passed earlier the same day); pytest not re-run.

NOT DONE: live tests of the other CLIs (antigravity-cli, copilot-cli, auto-vibe, codex, claude-code, gemini-cli, qwen-code, goose, aider, auggie, iflow, cline, freebuff) and desktop apps (freebuff, gemini-app); OpenCode desktop send used a button named "Choose agent" and its connect check may have read the side bar: inspect; UIA-only apps still need the foreground; owner rule: app testing runs through the harness and OpenClaw, not through Claude agents.

## 0a. 2026-11-27 owner UI session (newest; supersedes section 0 where they differ)

Done and tested (lint, harness 498, providers 123, server 1569 passed / 31 skipped, security 66, e2e tasks/performance/autopilot/browser-context/ui-features, plus run/settings/working/router earlier the same day; pytest not re-run):
`npm start` starts llama-server (below-normal priority) + OpenClaw Gateway and configures the harness (verified live once: brain ready after about 3 min; HARNESS_NO_BRAIN=1 skips); Windows no-browser setting fixed (needs `%s`); child processes hidden (`quiet-processes.ts`, not verified visually); router stall guard (`router/stall-guard.ts`: 90 s direct, 150 s agent, 300 s acting/desktop); connections automatic by default (owner decision; HARNESS_AUTO_CONNECT=0 restores opt-in); chat UI (Up recall, folded prompts, mode kept across Plan, rail rename, running app/model, duration/todo/token fixes, MCP only in Settings).

NOT DONE, from the owner's list:
1. DONE (mock tests only, NOT TESTED on a real app): installed desktop apps are opened and connected when a prompt needs them (`DesktopManager.isOpenable/openWindow`, router candidate in `models.ts`), also when the same product's CLI is not connected; not for small talk; a failed app is left alone 15 min; HARNESS_AUTO_CONNECT=0 switches it off. Freebuff's desktop path no longer resolves to the CLI shim. Open: live test with the owner present; the app window appears (not minimised); non-Chromium apps are not started; Codex desktop (Store folder, no .exe path) cannot be started; `tests/e2e/desktop.mjs` is stale (expects the old consent-off design).
2. Reuse one chat/session per connected app, recreate if deleted (check what desktop-agent/acp already do).
3. One dedicated folder (history) for CLIs/desktop apps that demand a path.
4. Chatbot apps: enumerate and use every model in their pickers.
5. Lazy loading: start-up still prepares every agent and keeps all ACP sessions warm; load only the routed one, pre-load the fallback near a quota limit.
6. Full in-harness browser (not URL-only) used by all browser tasks.
7. Loading animations for slow panels.
8. UI switch for automatic connections; verify live that no console window or browser tab appears.

## 0. CURRENT STATE (2026-11-26, latest) — SUPERSEDES the state/open-work parts of sections 2, 5, 6, 7

Commits after the first handoff: `bd9fe4b` (type/lint fixes), `b143750` (**all work packages finished and verified**), `9dbfb4a`, `410e19a`, `d2114ef` (closed security open items: app `onClose` debuggable shutdown, `cmdJoin` quoting in `opencode-server` and `model-pool`, `runCliAgent` fullConsent guard, `planner.ts` remote-allow-origins), `c5225c9` (updated acceptance reports).

Full verification on current HEAD:
- `npm run build`: PASS (0 errors across all workspaces).
- `npm run lint`: PASS (0 problems).
- `npm test`: PASS (harness 498 passed, 5 skipped; providers 123 passed; server 1561 passed, 31 skipped, 0 failed). Total 2182 JS/TS unit & integration tests pass.
- `npm run test:security`: PASS (secrets check: 1019 files scanned, clean; 66/66 security tests passed).
- `python -m pytest -q`: PASS (198 passed, 40 skipped).
- Web E2E (`packages/web/tests/e2e/*.mjs`): all 8 suites PASS (run, settings, working, tasks, performance, browser-context, autopilot, router).
- Deterministic E2E Full Pipeline (`scripts/e2e-full-flow.ts`): all 24 stages PASS (happy path, failed verification ledger, quota handover, rules fallback, benign prompt guard, harmful prompt refusal, prompt injection immunity).
- Fresh-user check (`scripts/start.mjs` clean temp dir): PASS (UI root 200, health 200, Universal Router · Auto model selectable).
- RLVR dataset export (`scripts/rlvr/export_dataset.ts`): PASS (dry-run and export on real records verified).

All security work packages (WP1–WP6) and E2E findings (F1–F7) are fully implemented and verified.
Ports 4747, 18890, 8089, 8090 are confirmed closed and free. Working tree is clean.

---------------------------------------------------------------------------
## 1. What the product is (the goal)

Harness-Studio (older names: Harness-Studio, harness-studio). The harness is "the head": it owns tool calls, file writes, verification and the task record. A small LOCAL brain model decides where a prompt should go; the work is done by existing coding agents (CLI agents, desktop apps, chatbots) through ONE generic connection mechanism — no per-app code.

Pipeline: `User prompt -> OpenClaw Gateway (vci-router plugin) -> local brain (Qwen3.5 4B, BotPsy 0.8B fallback) -> application/model selection -> real coding agent -> result collection -> harness file writing -> build/test verification (repair rounds) -> final report`.

Also required by the owner:
- Autopilot: discovers apps/models, benchmarks, assigns levels, connects CLI apps and (consent default ON) desktop apps.
- Quota-aware fallback and continuity; honest status; persistent tasks with leases.
- Connection ease order (easiest first): API/ACP > headless structured > PTY > Electron CDP > UI Automation > OCR > human-like last resort (opens the app, pastes the prompt, reads the answer back, in the background where Windows allows, otherwise briefly foreground, always recording which).
- When one product has both CLI and desktop, router picks the easiest way.
- RLVR (verifiable-reward) records so the owner can later train their own model.
- Web UI (React) with "Universal Router · Auto" in the model picker (never the automatic default).

Packages: `packages/harness` (agent loop, tools, permissions, hooks, MCP, CLI), `packages/providers`, `packages/server` (Fastify API 127.0.0.1:4747, router, connectors, autopilot, tasks), `packages/web`, `packages/shared`; `openclaw-plugin/vci-router`, `openclaw-config/`, `vci_brain/` (Python brain/RLVR/tokenizer), `scripts/` (stack, live tests, rlvr), `docs/engineering/**` (all reports). Read `AGENTS.md` (repo root) first: conventions, provider/secret rules, clean-room rule.

---------------------------------------------------------------------------
## 2. History in one page

- Earlier disaster: a cleanup bug deleted subfolders of harness-studio. The project was rebuilt from the owner's `mesh-harness` copy plus a transcript replay. Recovery material lives in `D:\recovery` — NEVER touch, move or delete it (writing new backups under `D:\recovery\backups` is allowed).
- Rounds completed (commits on `recovery/stabilise`): f6ed2a2 baseline, 5896447 phases 2-10 (BotPsy backend, discovery, benchmarks, routing/quota/fallback, browser), c276126, d2b1f92, 176b290 (LiveTask on routed turns), ee01aba (live acceptance, ACP hardening, Tasks UI, RLVR record), fa7a690 (router row in picker), bc519b8 (round 2: CLI fixes, desktop consent default, ease ranking, electron-cdp, search chain, product gaps, connector layer, harness parity, distinct plugin causes), 0664fa2 (Qwen3.5 4B brain, connectors wired, human-like fallback, slash commands, build fix), aa1e08b (endpoint rung, structured/HTTP/MCP ways, intent-only guard, clipboard/OCR reading, hybrid driver order), 7c9c330 (browser pop-up fix: no-browser env for connector launches), **3ede2ba = WIP snapshot, UNVERIFIED** (everything done after 7c9c330, see section 5).
- Last FULLY verified state: commit aa1e08b plus 7c9c330 (targeted tests only). At aa1e08b: build/lint/tsc clean; harness 352 passed (5 skipped); providers 123; server 1341 passed (31 skipped); security gate 66; pytest 190 passed (40 skipped); e2e suites run/settings/working/tasks/performance/browser-context/autopilot/router all PASS. Commit 3ede2ba has NOT had the full pass: `npx tsc --noEmit -p packages/server` was clean on it, nothing else was run after the agents' edits. FIRST JOB of the next agent: run the full verification (section 8) and fix what broke.

---------------------------------------------------------------------------
## 3. Owner rules (non-negotiable)

1. "DELETE ONLY FILES OR FOLDERS THAT ARE PROVEN TO BE UNNECESSARY. PROTECT EVERYTHING ELSE. If uncertain, retain the file." No `git reset --hard`, `git clean`, `git stash`, broad deletes, or mass reformatting.
2. Never touch `D:\recovery`, never delete anything in `D:\models`, never edit the OpenClaw checkout `C:\REA-ClaudeCode\openclaw-main\openclaw-main` (read-only).
3. Never claim success without test evidence. Mock tests and fake-CLI/fixture tests are NOT live proof; label every result mock / local-fixture / live.
4. No paid-quota use and no real login-gated CLI/AI desktop app interaction beyond what the owner explicitly authorised. The owner authorised ONE tiny prompt per installed CLI/app test in the last round (done for CLIs, not finished for desktop apps). Never sign in, never type or store passwords/keys/tokens, never accept terms or purchases; a login/paywall is reported as `needs-login`/`needs-payment` and skipped.
5. Desktop consent is ALWAYS ALLOWED by default (one persisted switch to turn it off; never ask again). Never drive a terminal, a browser, or the app that runs the harness; never close windows you did not open; restore the user's foreground window and clipboard (a past incident closed a user's Notepad window).
6. Clean-room only: never use leaked/decompiled Claude Code source or `claude.exe` internals. Build from public docs and `--help` output. (The owner asked for it once; it was refused.)
7. Laptop: CPU only (no dedicated GPU), 15.7 GB RAM, integrated LPDDR5, it overheats. Run ONE heavy thing at a time (tests, builds, model server), use below-normal priority and about half the cores for llama-server, pause between model prompts, stop the model server when idle. Never run full suites in parallel.
8. Finish tasks fully and verify; do not hand back lists of gaps; do not ask unnecessary questions; do not waste tokens.
9. Never put API keys in files; secrets live in the vault under `provider:<id>`.
10. Tests must keep passing offline. Do not weaken or edit an existing assertion without telling the owner (a classifier once blocked such an edit until the owner approved; the autopilot e2e consent sentence and `flow-full` F test were updated with approval/with the owner's changed decision — see git history).
11. Always report outcomes faithfully: failures, skipped steps and "NOT TESTED" are reported plainly.

---------------------------------------------------------------------------
## 4. Environment facts

- Ports: harness API `127.0.0.1:4747`; OpenClaw Gateway `18890` (loopback, token auth); llama-server brain `8089`; `8090` is used by the stack scripts for the second worker (check `scripts/stack.mjs` before relying on it). Start/stop: `npm start`, `npm run stack`, `npm run stack:status`, `npm run stack:stop`. `scripts/stack.mjs` needs `BOTPSY_LOG_DIR=D:/models/botpsy-0.8b/logs` unless fixed (line 41 was fixed to forward slashes).
- llama.cpp b10991 (winget), CPU-only. Models in `D:\models`: `qwen3.5-4b` (brain, Q4_K_M), `botpsy-0.8b` (Q8_0, fallback) and `botpsy-0.8b-q4km`, `qwen3.5-2b`, `phi-4-mini`, `qwen3-4b-instruct-2507`, `granite-4.0-micro` (downloaded, NOT evaluated), and the owner's own `Spark-X2.5-4B-Q5_K_M.gguf`, `Qwen3-4B-Q4_K_M.gguf`, `Llama-3.2-3B-Instruct-Q4_K_M.gguf` (Llama loads but its tool-call test aborted with HTTP 500, no scores). Registry: `openclaw-config/brain-models.json`; launch: `openclaw-config/start-llama-server.ps1`.
- User state: `~/.harness` (settings, `cli-connections.json`, `model-pool.json`, `data/` incl. `api-token`). After the e2e run these files were restored from backups taken AFTER unintended probes, so they are not byte-identical to the originals. Active OpenClaw config was backed up to `D:\recovery\backups\openclaw-config-20261125-155220\`.
- Git identity is not configured on this machine. Commit with `git -c user.name=recovery -c user.email=recovery@local commit ...` (the repo's earlier commits use that author). Line-ending warnings (LF->CRLF) are harmless noise.
- Claude Code transcripts (history, for deep questions only): `C:\Users\sb791\.claude\projects\C--REA-ClaudeCode\*.jsonl`; memory index: `C:\Users\sb791\.claude\projects\C--REA-ClaudeCode\memory\MEMORY.md`. Do not read transcripts wholesale (huge).
- Tooling traps: Git Bash heredocs can collapse backslashes (use a file-edit tool for regex/backslash code); PowerShell 5.1 has no `&&`; `AttachConsole failed` lines in test output are noise; the live-CDP test in `connectors-testbed.test.ts` and `flow-full` test G were each flaky once under load and passed alone.

---------------------------------------------------------------------------
## 5. What is DONE (with evidence location)

Verified at aa1e08b (see section 2): the rebuilt project, routing/quota/fallback, TaskStore/LiveTask, TaskRunner, RLVR record, autopilot, browser search/fetch with SSRF guard, connector layer wired (CLI way finder, PTY, desktop planner, hybrid driver), human-like fallback (UIA / clipboard Copy / OCR reading), endpoint-injection rung with counting relay, structured/HTTP/MCP ways, intent-only guard, nine slash commands in the app server, distinct OpenClaw plugin cause codes, brain model selection (Qwen3.5 4B).

Brain evaluation (held-out, 70 items, greedy): Qwen3.5 4B intent .99 / level .98 / decision .86 / tool-args valid .94 / ~5.3 s / 4.1 GB; Spark-X2.5 4B .93/.89/.84/.33; Qwen3 4B .81/.86/.77/.15; Qwen3.5 2B .73/.73/.73/.60; BotPsy 0.8B .51/.68/.73/0.00. Details: `docs/engineering/live/brain-model-selection.md`, data in `docs/engineering/live/data/model_eval_*.json`.

Done AFTER aa1e08b and committed only as WIP 3ede2ba (code written, targeted tests passed per each agent's report, full suites NOT run):
- Browser pop-up fix (7c9c330, small, tests passed): Aider opened `aider.chat/docs/llms/warnings.html` repeatedly; connector launches now set `BROWSER` to a no-op.
- Repair round (`router/repair.ts`, `router/approval-gate.ts`): up to 2 same-agent repair rounds for intent-only/empty replies before fallback; approval flags only through `wayMayAct` + consent gate. Doc: `docs/engineering/live/repair-round.md`.
- Desktop leftovers (`router/desktop/knowledge.ts`, `unconnectable.ts`, `a11y-wake.ts`, hybrid driver plans at first use for running apps). Doc: `docs/engineering/live/desktop-leftovers.md`.
- CLI leftovers (HTTP server pool, WSL CLIs `wsl:<cmd>`, version re-probe, user-command validation, no-browser guard tests). Doc: `docs/engineering/live/cli-leftovers.md`.
- RLVR groundwork: dataset export (`session/rlvr-export.ts`, `scripts/rlvr/*`), tiny tokenizer baseline, readiness/schema/tokenizer plan docs (`docs/engineering/RLVR_*.md`), safe eval-set extension tools. Real data is nearly empty (15 outcomes, 1 usable routing row).
- Security audit and plan: `docs/engineering/SECURITY_HARDENING_PLAN.md` (18 findings F1–F18, 6 work packages). Implemented: WP1 (permission engine/hooks: F1,F2,F3,F4,F17), WP2 (API token + origin policy + terminals + secrets off the command line: F5,F6), WP5 (`/export` and `/add-dir` containment: F14), WP6 (hygiene, redaction, SSRF review, diagnostics sanitising: F15,F16,F18).
- Wiring: user-added commands persisted, `closeHttpServers()` on shutdown, RLVR repair count, gateway token registered with redactor, plugin tsconfig base restored, `check:secrets` first step of `test:security`.
- Real CLI live results (16 installed CLIs, one tiny prompt each through the harness ladder): `docs/engineering/live/real-cli-live-results.md`. Connected: OpenCode (ACP, 241 s), Antigravity CLI (ACP), Copilot CLI (headless), Vibe (headless), Aider via local endpoint. Rate-limited: Codex. Needs payment: Goose, Hermes, Qwen Code. Needs login: Claude Code, Gemini CLI, Auggie, iFlow, Cline. Failed: Vibe over ACP, Freebuff. Not installed: cursor-agent, amp, droid, crush, claude-code-acp, codex-acp. Error-reporting bugs fixed in `acp.ts`, `acp-brain.ts`, `availability.ts`, `cli-text.ts`, `endpoint-injection.ts`.
- Live end-to-end run with Qwen3.5 4B (partial): `docs/engineering/live/e2e-full-run.md`. 4 prompts ran; tests passed in the temp workspace but harness-owned writing/verification/repair never ran (OpenCode edits files itself, verification was `not-applicable`).

---------------------------------------------------------------------------
## 6. Agents (work packages) — roster, goals, state

All of these were Claude Code subagents. None is running now. Three failed with "5-hour usage limit"; their partial edits are in commit 3ede2ba — READ their diffs before continuing, do not redo.

| Agent / package | Goal | State |
|---|---|---|
| Brain model selection | evaluate candidates, pick brain, configure OpenClaw | DONE (Qwen3.5 4B) |
| Universal connector (integration) | wire connector layer + human-like fallback | DONE (aa1e08b) |
| CLI ladder gaps / desktop gaps (round 3b) | endpoint rung, structured/HTTP/MCP, intent guard, clipboard/OCR | DONE (aa1e08b) |
| Slash commands agent | implement `/status /context /config /export /hooks /skills /add-dir /output-style /tasks` | DONE |
| A: repair round | same-agent repair + approval gate | DONE (WIP commit) |
| B: desktop leftovers | plan order for running apps, knowledge lookup, unconnectable reasons, a11y wake | DONE (WIP commit) |
| C: CLI leftovers | HTTP pool, WSL, version re-probe, user commands | DONE (WIP commit) |
| D: RLVR groundwork | dataset export, tokenizer baseline, docs, eval extension | DONE (WIP commit) |
| Security audit | read-only plan | DONE (`SECURITY_HARDENING_PLAN.md`) |
| WP1, WP2, WP5, WP6 | security packages | DONE (WIP commit) |
| Wiring leftovers | loose ends of finished packages | DONE (WIP commit) |
| E: real CLI live tests | 16 CLIs through the ladder | DONE (`real-cli-live-results.md`) |
| Live e2e run (gentle) | full pipeline with local brain | DONE but only partly achieved; findings F1–F7 below |
| **WP3: CLI launching security** | F7 flags, F8 approval flags via gate, F9 cmd.exe quoting, F10 env filtering, F13 ACP default deny | **FAILED (rate limit), PARTIAL**: new files `connectors/agent-env.ts`, `connectors/cmd-args.ts`, `router/approval-gate.ts`, tests `agent-env`, `cmd-quoting`, `cli-access-flags`, `acp-permissions`, `acp-fs-guard` exist — verify which findings are really finished and run their tests |
| **Fix package for e2e findings** | F1–F7 below | **FAILED (rate limit), PARTIAL**: `router/probe-consent.ts` exists (probe consent work started) — verify, then finish |
| **Real desktop AI apps live tests (F)** | one tiny message per installed AI desktop app through CDP/UIA/human-like | **FAILED (rate limit), PARTIAL**: evidence files `docs/engineering/live/evidence/real-desktop/{chatgpt,codex,gemini,antigravity,opencode}.json`, test `desktop-live-fixes.test.ts`; results doc `real-desktop-live-results.md` was not finished — read evidence, finish, document |
| **WP4: desktop control + DevTools launch security** | F11 (desktop control default for every scanned app, short denylist), F12 (unauthenticated DevTools port, relaunched app outlives harness) | **NOT STARTED** |
| First e2e agent (lost) | same as live e2e run | lost when the session ended; superseded |
| Earlier-round agents (previous sessions) | RLVR record, cleanup audit, browser search, product gaps, harness parity, universal connector research, plugin causes | DONE, docs under `docs/engineering/live/` |

---------------------------------------------------------------------------
## 7. What is OPEN / next (priority order)

0. **Verify the WIP commit** (section 8). Fix every failure. Check specifically: `verify.test.ts` ~line 133 and other tests using `allow_once` (WP1 made "allow once" single-use per `toolCallId`); live scripts that call the API now need the token (`Authorization: Bearer $(cat ~/.harness/data/api-token)`: `scripts/live/real-apps.ts`, `scripts/e2e-full-flow.ts`); web e2e scripts after WP2 (cookie `thevel_session`, strict Origin == Host).
1. **Finish the e2e findings (fix package):**
   - F1: every harness start/scan/autopilot probe sent REAL prompts to every CLI agent including login-gated ones (reached claude-code, Antigravity, Mistral Vibe, aider, OpenCode, Cline). Required: probing read-only by default (`--version/--help`, ACP/MCP `initialize`, model listing); a real-prompt test only on an explicit user action ("Test connection") or a persisted per-agent allow-list that defaults empty for login-gated/paid agents.
   - F2: at the "hard" fallback level the router offered login-access models of agents never connected (Antigravity got a prompt). Only proven ways may be routed; otherwise "no proved way in" with a clear cause.
   - F3: `POST /api/router/connections/command` registered `auto-<name>` ids that never matched the pool agent id; OpenCode's discovered headless way was `opencode --prompt` (TUI flag, "connected" after 301 s) — prefer `opencode run`; normalise one id per agent and migrate old records.
   - F4: same timeout named `timeout` in the plugin diagnostics and `unreachable` in the harness status — unify.
   - F5: first brain call after a llama-server (re)start times out at 25 s — real warm-up + cold-start-aware first-call budget with a distinct cause (`warming_up`).
   - F6: `scripts/stack.mjs` calls a dead recorded pid "started by the stack" — verify pid alive and image.
   - F7: with direct-file-access agents verification was `not-applicable`: run verification for routed turns whenever a test/build command is detectable, with repair; `needs_information` from the brain must stop and ask the user (prompt 3 case) unless the user said "just do it".
2. **Finish WP3**, then **WP4** (security plan sections for F7–F13, F11–F12).
3. **Finish real desktop app tests** (evidence exists for 5 apps: read it; one tiny message each; no sign-in; leave user windows untouched).
4. **Remaining security items from the plan**: hook `allowPrivate` not configurable (needs `HookConfig` field in `hooks/events.ts`), no DNS-pin for hook URLs, `readPluginCause` etc. (partly done in wiring), `/export` data-dir allowance, inlined export/add-dir validation in `manager.ts` (dedupe by exporting `safeExportTarget/writeExportFile/parseExportArgs/validateAddDir` from `packages/harness/src/index.ts`), `.tmp-cli-handshake/*.log` must pass the redactor, plugin's own `index.test.ts`/tsc (plugin `node_modules` empty).
5. **Known gaps from the reports:** Codex prose refusal under read-only sandbox (design decision); Freebuff offered only as PTY/interactive; Vibe ACP empty answer unexplained; real Codex endpoint injection (deriver does not produce Codex `-c` overrides); MCP-server way untested on a real CLI; structured-headless success path untested live; WSL path translation, ACP/PTY via `wsl.exe` untested (fake wsl only); Ctrl+A/Ctrl+C copy path never run live; OCR needs a Windows OCR language pack; accessibility wake check not called from the connect flow; no `app-registry.json` entry sets `desktop.framework`; background (non-focus-stealing) mode needs a writable value pattern and invokable send control — most Chromium chat inputs probably need brief-foreground; DRM detection by file names only; Java Access Bridge only checked as DLL present; agents on the `acts` path get no intent repair; `consentHighRiskApproval` not bound to a setting (WP3 may have done it — check); web UI does not use `isOwnerActionRequired()` yet.
6. **After fixes: re-run the live e2e test** once on the REBUILT code (`npm run build` first; never with the old dist), 4 prompts max, throttled, free/local agents only, harness-owned verification must show up, BotPsy fallback exercised, plus one prompt through the web UI. Update `e2e-full-run.md`.
7. **RLVR/own model:** decide label vocabulary (export routing target `{intent, level, app}` vs model_eval's worker reply schema needs a second renderer); decide `storePrompts` in the recorder; collect real data; hand-label refusal/ambiguity eval rows; tokenizer v0 is lost (v1 plan only; corpus re-download needs owner approval); evaluate the not-yet-scored candidates only if the owner wants (Phi-4-mini, Qwen3-4B-Instruct-2507, Granite).
8. Final: update `docs/engineering/FINAL_ACCEPTANCE_REPORT.md` and `LIVE_ACCEPTANCE_TEST_REPORT.md` with the true final numbers; commit.

NEEDS OWNER APPROVAL before doing: `blue_oak.json` download; tokenizer corpus download; any sign-in/credit purchase for needs-login/needs-payment CLIs (owner must do it); any further real-app prompts beyond one tiny message per app; enabling `HARNESS_ALLOW_REMOTE_OPENCLAW`.

NOT TESTED at all (never claim otherwise): real AI desktop apps beyond the partial evidence, paid/login-gated CLIs, real WSL, real Chromium with accessibility off, Ctrl+A/C copy, a prompt through the web UI with the local brain, the BotPsy fallback in a live chain after the Qwen switch, security fixes at runtime (only unit/targeted tests).

---------------------------------------------------------------------------
## 8. How to verify (run ONE at a time, in this order; laptop-safe)

```
cd C:\REA-ClaudeCode\harness-studio
npx tsc --noEmit -p packages/server          # quick type check
npm run build
npm run lint
npm test                                      # builds, then harness, providers, server suites (server ~1340 tests, slow)
npm run test:security                         # check:secrets + build + 66 security tests
python -m pytest -q                           # expect ~190 passed, 40 skipped
node packages/web/tests/e2e/run.mjs           # then settings, working, tasks, performance, browser-context, autopilot, router (same folder, .mjs)
```
- Targeted test: `cd packages/server; npx vitest run tests/<file>.test.ts`.
- `connector-ways.test.ts` takes ~150 s; desktop real-window tests are gated by `HARNESS_DESKTOP_REAL=1` and move real focus: keep them off unless the owner is present.
- No other process may use the heavy resources while you run these. If you run several agents in parallel, use a lock directory: `mkdir <scratch>\heavy.lock` before any vitest/tsc/build, `rmdir` after (stale after 15 min).
- Do not start servers/models on 4747/18890/8089/8090 while a live run owns them. After any live run: stop everything you started and confirm the ports are closed (`netstat -ano | findstr ":4747 :18890 :8089 :8090"`).

---------------------------------------------------------------------------
## 9. Operating procedure (how the previous agent worked — copy this)

1. Read this file, `AGENTS.md`, then the doc for the area you touch (`docs/engineering/live/*.md`, `SECURITY_HARDENING_PLAN.md`). Check `git log --oneline -5` and `git status`.
2. Keep a task list; one step in progress; verify each step with a real command; report outcomes honestly (pass/fail with numbers).
3. Prefer targeted tests while editing; run the full verification once per milestone.
4. Parallel work: use separate agents/workspaces ONLY on disjoint file sets (state each agent's owned files), never two agents on one file; no agent runs `npm run build` while another depends on `dist`; a coordinator integrates and runs the final full verification.
5. Every agent: read-before-edit, small targeted edits, no reformatting, no commits (the coordinator commits), report briefly: files changed, tests run + results, open items, honest labels (mock / local-fixture / live).
6. Commit only when the owner asked or at a verified milestone; message style: what changed + evidence; trailer per your tool.
7. Write findings into the matching doc under `docs/engineering/live/` as you go so a crash loses nothing.
8. When blocked by an owner decision, ask once, with a recommendation; otherwise decide and note it.

---------------------------------------------------------------------------
## 10. Key files map (verify paths with Glob before relying on them)

- Routing/connections: `packages/server/src/router/{connect,models,router,transports,cli-text,pty-agent,repair,approval-gate,intent-guard,local-endpoint,connector-streams,connector-bridge,connection-ease}.ts`, `router/desktop/*`, `connectors/*` (probes, planner, profile, endpoint-injection, cookbook.json, runner, deps, wsl, user-command, agent-env, cmd-args), `agents.ts`, `acp*.ts`, `desktop-scan.ts`, `inventory/*`, `autopilot/*`.
- Tasks/RLVR: `session/{live-task,task-state,manager,rlvr-hook,rlvr-export,rewards,trajectory}.ts`, `routes/{tasks,rlvr}.ts`.
- Server core/security: `app.ts`, `start.ts`, `static.ts`, `middleware/{auth,api-token}.ts`, `vault/*`, `openclaw/*`.
- Harness core: `packages/harness/src/{permissions,hooks,commands,net,context,settings}/*`, `repl.ts`.
- OpenClaw: `openclaw-config/*`, `openclaw-plugin/vci-router/src/*`, `scripts/stack.mjs`.
- Live scripts: `scripts/live/*` (real-cli-live.ts, real-apps.ts, model_eval*.py, local-model.ts, ...), `scripts/rlvr/*`.
- Reports: `docs/engineering/*.md`, `docs/engineering/live/*.md`, `RECOVERY_REPORT.md`.

---------------------------------------------------------------------------
## 11. MASTER PROMPT for the next agent

(The same text is saved in `docs/engineering/HANDOFF_MASTER_PROMPT.md`.)
