# Live acceptance test report — UNIVERSAL-HARNESS

Compiled 2026-11-24 on branch `recovery/stabilise`. Machine: Windows 11, 15.7 GB RAM, CPU only (no GPU), llama.cpp build 10991, OpenClaw 2026.11.3, Node 24, Python 3.14. Per-test detail (Test ID, feature, environment, configuration, steps, expected, actual, evidence, duration, status, class) is in the files under `docs/engineering/live/`; this file is the index plus the consolidated verdict.

Status words: **PASS / FAIL / NOT TESTED / BLOCKED**. Evidence classes are kept apart: **U** unit · **M** mock integration · **L** local live (real local processes: llama-server, Gateway, harness) · **X** real external application · **I** real internet. A mock is never reported as live.

**Overall: NOT fully accepted.** The local live chain and the internet browser flow work with the limits below. No paid app and no desktop app was run (no permission), so the chain "real coding agent → result → harness write → verify" is PASS only for free/local agents and only partly for them.

## 1. Unit and mock integration (class U / M)
Run by the coordinator on 2026-11-26 (all workspaces built cleanly first):
| Suite | Result |
|---|---|
| `npm run build` | PASS (0 TypeScript errors across all workspaces) |
| `npm run lint` | PASS (0 problems) |
| providers / harness / server (vitest) | 123 / 498 / **1561 passed, 31 skipped, 0 failed** |
| security gate (`vitest.config.security.ts`) | **66 passed, 0 failed** |
| Python `pytest vci_brain` | **198 passed, 40 skipped** (40 skips: 13 blocked by lost v0 tokenizer artifact, 27 waiting on owner blue_oak.json download approval), 0 failed |
| web e2e: run / settings / working / tasks | PASS 46 / 34 / 31 / 39 assertions |
| web e2e: performance / browser-context / autopilot / router | PASS 38 / 298 / 37 / 36 assertions |
| Deterministic E2E Full Pipeline (`scripts/e2e-full-flow.ts`) | **PASS 24/24 stages** (pipeline, write, verify, repair, quota handover, rules fallback, safety guard) |
| Fresh user start check (`scripts/start.mjs` clean temp dir) | **PASS** (UI 200, health 200, Universal Router · Auto selectable) |
| RLVR dataset export (`scripts/rlvr/export_dataset.ts`) | **PASS** (verified on real records, format aligned, schema valid) |
Mock integration inside these: fake Gateway, stand-in CLI agents, scripted MockProvider, fake pages. They prove wiring and logic, not live behaviour.

## 2. Real AI applications (class X) — `live/real-apps.md`
Rule applied: no paid quota, no desktop windows, API keys stripped from the test process; only OpenCode Zen models marked `access=free` and a local BotPsy server were used.
| ID | Test | Status |
|---|---|---|
| RA-01 | Discovery through the product (`scan_check`, `POST /api/router/scan`, `GET /api/inventory` on its own server): 29 entries; 10 ACP CLIs and 5 headless CLIs CONNECTABLE; Freebuff CLI, Antigravity IDE, VS Code, Claude Desktop, Ollama UNCONNECTABLE; 7 desktop apps NEEDS_CONSENT | PASS (L) |
| RA-02 | Aider (real CLI) via the harness's headless transport against a local BotPsy model: adds `mul` to a disposable project, `node --test` passes (50 s); plain CLI run also passes (73 s) | PASS (L) |
| RA-03 | Abort mid-run leaves 0 Aider processes (3 before) | PASS (L) |
| RA-04 | OpenCode on a free Zen model: router connects (80–140 s); abort mid-turn stops the session in 1.5 s | PASS (X, free) |
| RA-05 | OpenCode over ACP, end-to-end task: router-selected way, harness-owned write | **FAIL** (defect D-1) |
| RA-06 | Reconnect after killing the OpenCode server | **FAIL** (same cause D-1) |
| RA-07 | Paid/login-gated CLIs (Claude Code, Codex, Gemini CLI, Qwen Code, Copilot CLI, Goose, Hermes, iflow, cline, auggie, Mistral Vibe, vibe, agy) | NOT TESTED (needs paid quota/login) |
| RA-08 | All desktop apps (ChatGPT, Codex desktop, Gemini, Antigravity, Copilot, Freebuff, OpenCode desktop) | NOT TESTED (needs desktop consent) |
| RA-09 | Resume after reconnect for ACP/PTY agents | NOT TESTED (blocked by D-1) |
Defects found, none fixed (design decisions): **D-1** OpenCode ACP plan mode (`acp-brain.ts` `setMode("plan")`) makes the model answer "plan only, approve first" instead of emitting a `<tool_call>`; a one-sample connection proof can pass and the way then fails every real task; removing plan mode lets the agent edit files itself, which harness-owned writes correctly refuses. Options: prove the way twice, prefer the tools-off server way, or treat a plan-only reply as a failed step. **D-2** (environment) OpenCode's free allowance was used up ("Free usage exceeded"). **D-3** the OpenCode server transport timed out (240 s) against an inline local provider; cause not established. Aider given only a file pointer wrote a bogus path; fine with the inline way.

## 3. Real internet browser (class I) — `live/browser-live.md`
Real Chromium through the existing controller against github.com and DuckDuckGo. The coordinator re-ran the script on the rebuilt server: **11 tests, 0 failed**.
| ID | Test | Status |
|---|---|---|
| BL-01 | `https://github.com` → 200, title read | PASS |
| BL-02 | `GitHub` typed as a name → omnibox decides a DuckDuckGo search (kind=search) but DuckDuckGo answers the headless browser with its HTTP 418 page | BLOCKED (search results unreachable) |
| BL-03 | natural-language query via DuckDuckGo | BLOCKED (418) |
| BL-04 | open a real search result | BLOCKED (no results; opened `docs.oracle.com/en/java/` directly as a labelled fallback) |
| BL-05 | back / forward / reload, url + title follow history | PASS |
| BL-06 | `file:`, `javascript:`, `data:`, `chrome:`, `view-source:`, `ftp:`, 169.254.169.254, metadata host refused with 400 | PASS |
| BL-07 | unresolvable domain falls back to a search; unreachable port reports an error | PASS after fix (first run FAIL: fallback "interrupted by another navigation"; `open()` now retries up to 3×; re-run on rebuilt server PASS) |
| BL-08 | select the real "Sign in" element: outerHTML, 16 computed styles, 1 matched rule, element crop (click landed on inner span; the link is in `ancestors`) | PASS |
| BL-09 | github.com set 11–21 cookies: none, and no storage values, in the payload (8 values checked, 0 leaked) | PASS |
| BL-10 | selection → prompt → session message (202) → rule-based task analysis → scripted MockProvider received the fenced "untrusted DATA" prompt | PASS (L; brain = rules + mock model, **not** BotPsy/Gateway on that instance) |
| BL-11 | console and network evidence | PASS |
| BL-12 | opt-in unit-level live test of the BL-07 fix (real Chromium + DNS) | PASS |
NOT TESTED: web-panel UI against the live internet, cookie-consent interaction, redirects other than github.com→`https://github.com/`; the status response has no `loading` field (durations only). DuckDuckGo from headless Chromium is effectively unusable here: a headed browser or a second search engine is a design decision for you.

## 4. Live BotPsy fallback (class L unless MOCK) — `live/botpsy-and-server.md`
Real Q8_0 model → real `llama-cpp` provider → real Gateway → real `vci-router` worker (`llama-server` backend).
| Case | Actual result | Status |
|---|---|---|
| Normal high-confidence | `bug_fix`, confidence 0.738, `execute` | PASS |
| Low confidence | "can you look at that thing from yesterday" 0.4604 and "Set up the thing on the server" 0.3172 → `low_confidence` → rule-based fallback | PASS |
| Ambiguous task | "do the thing with the stuff" → `unclear` 0.944 / `needs_information`; with other candidate names the same text became `code_explanation`/`execute` (the model is sensitive to candidate names) | PASS (limitation recorded) |
| Unsupported application | "use cursor" named no app, rules decided; model also fails to honour a named available app (e.g. codex) | PASS (limitation recorded) |
| Invalid reply | real model cannot emit one (grammar); non-JSON, missing fields, wrong kind, bad label, HTTP 500, low confidence tested through the real worker with a **labelled mock stub** → all `ok:false` | MOCK; real-model case NOT TESTED |
| Missing required fields | worker and Gateway reject; a missing `level` makes the harness throw and fall back | PASS |
| Model timeout | 0.3 s backend timeout → `timeout`; harness timeouts 1/50/300 ms → "did not answer in time" fallback | PASS |
| Inference server down | first 5 requests waited 21–30 s, then circuit opened (0.17 s answers); after restart the next call (~3 min later) was ok | PASS (slow first requests after an outage: cause not found) |
| Security | `policy.ts` takes facts only; low-confidence/invalid replies cannot change permissions; refusals are advisory; `guard.ts` can only turn an unbacked refusal into the rules' decision | PASS (code inspection + tests) |
Honest signals: the confidence is derived from the model's token probabilities by the backend (not a calibrated mechanism; the report shows the real numbers). Model quality is weak: intent ≈ 65%, named app ≈ 25%; the deterministic policy contains wrong labels but does not correct them. The plugin maps low_confidence, timeout and unreachable all to `unavailable/transport`, indistinguishable from an outage at the Gateway (plugin change not made).
Defect fixed here: the refusal-veto cue `routes?` matched wrapper text and overruled correct refusals; now plural `routes` plus singular `route` only after a determiner ("a/the/new/express route"); tests both directions (Python + server). A timeout message printed "within 0s" for 0.3 s: fixed (`:g`).

## 5. Full harness server on 4747 (class L)
Started with `stack.mjs --isolated` (start.mjs has no isolation option and would use the real `~/.harness`). Server up in 3 s; `/api/health` and `/api/openclaw` PASS (`pluginReachable true`); VCI brain selection, live BotPsy inference, real `OpenClawService.advise` and error classification PASS; error handling 400/404 as expected; shutdown via `stack stop` took 9 s (forced `taskkill`). First Gateway start took ~460 s under load from other agents. In that isolated PATH no apps are found, so candidate selection and a routed session turn on 4747 were **NOT TESTED** (no connectable agent); graceful shutdown NOT TESTED.

## 6. Quantisation comparison (class L) — `live/botpsy-and-server.md`, raw data `live/data/`
Same revision `17bb36aa`, same llama.cpp build, context 16384, one config at a time, 3 trials each, 40 hand-labelled prompts (`scripts/live/eval_set.json`), other agents using the CPU at times (latency numbers are noisy). Q4_K_M file `botpsy-0.8b-q4_k_m-imat.gguf`, sha256 verified against the Hub.
| Metric | Q8_0 | Q4_K_M (imat) |
|---|---|---|
| File size | 812 MB | 529 MB |
| Peak RAM | 1274 MB | 1015 MB |
| Cold TTFT (1.7k-token prompt) | 6.6 s | 5.3 s |
| Decode | 19.7 tok/s | 22.1 tok/s |
| Tool-call validity (3×10) | 100% | 100% |
| Decision accuracy | 83.3% | 85.0% |
| Task success | 90.0% | 92.5% |
| Mean worker latency per decision | 2.26 s | 2.52 s |
Differences in accuracy are within one item of 40; the worker latency was higher for Q4 in this run. **Decision: keep Q8_0 as the default (no config change); Q4_K_M is a valid choice when memory matters.** Not measured separately: low-confidence fallback accuracy per quantisation beyond the shared eval set.

## 7. Other live-path work in this phase
- ACP hardening (`live/acp-and-stack.md`): symlink/junction escape, secret-file deny list and log redaction closed with tests (7 in `acp-fs-guard`); `stack.mjs` starts llama-server itself (8 tests with injected fakes; the real stack start/stop through the new code path NOT TESTED).
- Task runner on the live path (`live/task-runner-live.md`): structured prompt with version+hash on every routed attempt, quota fit before the turn, continuation of only unfinished work on the next app, each fallback its own attempt, approval-required downgrade (6 tests, class M: fake agents). Still open: no endpoint/UI to approve a downgrade or resume; the quota ledger has no production limits, so pre-start checks mostly return `unknown`; `TaskRunner` is not the orchestrator (`ModelRouter.run` is the loop).
- Tasks UI (`live/tasks-ui.md`): Routing → Tasks tab, only COMPLETED is green; e2e 33 assertions.
- RLVR progress tracking (`live/rlvr.md`, `RLVR_MODEL_PROGRESS.md`): reward functions, trajectory recorder, progress report, GRPO/RFT export; 30 unit tests; not wired into the live path, nothing live.

## 8. What needs your permission or a decision
1. Paid or login-gated CLI apps and paid OpenCode Zen models (D-1 retest needs an allowance reset).
2. All desktop apps (needs desktop consent and UI control).
3. A larger local model than BotPsy 0.8B and an agreed way to point Goose/OpenCode at a local server.
4. D-1: how OpenCode over ACP should be proven/used (see section 2).
5. DuckDuckGo from headless Chromium: headed mode or another search engine?
6. Download `blue_oak.json` (27 Python tests wait on it).
7. Plugin: report low_confidence/timeout distinctly instead of `unavailable/transport`?
