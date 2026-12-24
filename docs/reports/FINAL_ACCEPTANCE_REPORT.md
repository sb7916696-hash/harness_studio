# FINAL_ACCEPTANCE_REPORT

Updated 2026-11-17 against the 24 deliverables of PART 25 of the master prompt, plus the desktop and chatbot work added since.
"Done" means code plus a passing test or a recorded live check on this machine. Every limit is stated in the last section.

## Verdict

Accepted as a working system. Everything that can be built and verified without the user is built and verified. What remains open needs the
user: training the model on Kaggle (the trained VCI brain is still run C, which failed its 90% gate at 69.3%; a corrected v5 round is packaged),
and signing in to the CLI agents that are not signed in on this machine.

## Verification run for this report (2026-11-17, final code)

| Check | Result |
|---|---|
| `npm run build` (all workspaces) | ok |
| Typecheck, server and web | clean |
| `npm run lint` | 0 problems |
| Server tests (vitest) | 64 files passed, 908 tests passed, 14 skipped (the opt-in real-Gateway and real-focus tests) |
| Python tests | 215 passed |
| Browser e2e, 8 scripts | all pass (run 46, settings 34, working 31, performance 29, ranking 24, autopilot 37, desktop 24, browser-context 298 assertions) |
| OpenClaw plugin against the real worker | 16 of 16 |

## The 24 deliverables

| # | Deliverable | Status | Evidence |
|---|---|---|---|
| 1 | Refined VCI BRAIN | Built, **not accepted** | run C test exact 69.3% vs the 90% gate; v5 data and bundle ready; needs the user's Kaggle run |
| 2 | Reproducible training pipeline | Done | v5 notebook dry run (8 cells) on CPU, bundle integrity check, return path through evaluate and gate on a stand-in; CUDA path unverified (no GPU here) |
| 3 | Dataset and licence registry | Done | `DATASET_CARD.md`, `DATA_LICENSES.md`, `DATA_QUALITY_REPORT.md`; hard-negative collision test |
| 4 | Model benchmark database | Done | 5 independent sources; live 2026-11-16: Aider 65, SWE-bench 43, Epoch 256, LiveBench 28 models; LMArena (Hugging Face) returned HTTP 500 |
| 5 | Application discovery | Done | real scan: 29 entries, 16 coding agents, 8 desktop apps; all 16 report a version |
| 6 | Model and provider discovery | Done | 715 models in 16 apps read from the apps themselves; a desktop app's model list read through its UI (ChatGPT Desktop) |
| 7 | Application benchmark runner | Done | run for real on Codex (1 of 3 correct, 2 timeouts), OpenCode (3 timeouts), Claude Code (not signed in, recorded as an auth problem) |
| 8 | Capability-ranking engine | Done | levels, fit, window, reliability, cost; `GET /api/router/ranking` with explanations; "Why this order" in the UI |
| 9 | Five-level classification | Done | LOW, MEDIUM, HIGH, MAX, EXTRA; thresholds 0/34/56/71/82 calibrated on 28 real models (percentile bands); name analysis for unmeasured models, capped at HIGH |
| 10 | Intelligent routing | Done | OpenClaw brain live with the trained checkpoint (0.3 to 0.7 s); routing accuracy measured on 760 held-out requests (intent 0.85, all five fields 0.64); false-refusal guard cut benign refusals from 31 to 4 of 666 |
| 11 | Quota monitor | Done | quota panel in the UI; rests and cooldowns now persist across restarts |
| 12 | Provider and application fallback | Done | tested, including handoff with context preserved |
| 13 | Context-preserving handoff | Done | tested |
| 14 | Existing ACP retained | Done | unchanged apart from session isolation |
| 15 | Browser omnibox | Done | tested |
| 16 | DuckDuckGo search navigation | Done | URL checked live (HTTP 200, no cookies); the unresolved-domain fallback is tested with a fake page only |
| 17 | Browser element selection | Done | open and nested shadow DOM, same-origin iframes, masked image crop; cross-origin frames and closed shadow roots are reported as not readable |
| 18 | HTML and CSS context extraction | Done | parent chain, siblings, computed styles, matched rules, accessible name and role, bounded and redacted |
| 19 | Safe browser-to-prompt | Done | the panel shows the exact redacted block before it is sent; planted-secret page test |
| 20 | Workspace executor | Done | harness owns writes; flow and security tests |
| 21 | Result verification | Done | the project's own test, build or lint command runs after edits through the permission engine, up to 2 repair rounds, ledger pass or fail from the result, task report at the end of the turn |
| 22 | Security and recovery tests | Done | restart persistence, interrupted-run resume and discard, crash-time checkpoint restore, torn and corrupt stores, planted secrets across every response, writes outside the workspace refused |
| 23 | Performance dashboard | Done | Performance tab (success, latency percentiles, charts, brain, quota) from the real ledger |
| 24 | Updated documentation | Done | `docs/vci-brain/`, `docs/engineering/` (STACK, RANKING, BRIDGE, VERIFICATION, DESKTOP_AGENTS, AUTOPILOT, TESTING_FLOW), this folder |

## Added since the original list

| Item | Status | Evidence |
|---|---|---|
| Desktop apps and chatbots through one universal driver (UI Automation, no per-app code) | Done | Edge-window fixture chatbot: 11 of 11 live tests (calibration, profile reuse, focus guard, password fields never read, Regenerate never clicked, model picker, new chat); **real round trip on ChatGPT Desktop**: the PONG probe answered, a profile stored, a second run from the stored profile answered |
| New named session per task, purpose title | Done | `purposeTitle`, used for the harness session, CLI session-name options where an app lists one, and desktop chats |
| Bridge (Harness-Studio as intermediary when an app cannot reach files, tools or enough input) | Done | planBridge, context supply, input fitting, numbered parts, relay loop capped at 2 rounds; flow tests |
| Model and effort choice per task, levels from benchmarks | Done | one candidate per usable model, locked models never chosen, effort chosen from what the app lists |
| Autopilot (discovers, benchmarks, levels and wires everything by itself) | Done | 8-step reconcile, state file, schedule, new-model detection; a real read-only run: 715 models, 318 measured, 209 estimated, 188 unmeasured |
| One-command stack (Gateway, worker, harness, autopilot) | Done | `npm run stack`, `stack:status`, `stack:stop`; plugin source and Gateway config template saved in the repo |

## Limits, stated plainly

- **The trained model.** Not trained since run C. v5 is packaged and verified up to the CUDA step; whether a model trained on it passes the gate is unknown.
- **Real CLI agents on this machine.** Codex (routes through OpenRouter and needs a key), Qwen Code and Gemini CLI did not pass the router's connection proof in a real run. They are reported as needing sign-in; the real write, verify and ledger stages are verified against stand-in agents, not these.
- **CLI model and effort selection** is checked against each app's own help and listing, not by a live call, because a CLI does not echo the setting back.
- **Desktop apps.** Only ChatGPT Desktop was driven live. Gemini and Copilot were not tried; Claude Desktop is never driven because it can host this session. Chats are not renamed in the app (the title is the first line of the first message). Apps whose content UI Automation cannot see are reported as not inspectable. Windows only; macOS and Linux drivers are a documented interface.
- **LMArena through Hugging Face** has not answered live in any run (HTTP 500 and 502). The other four sources carry the scores; calibration used four sources and a sample of 28 models.
- **Routing accuracy** was measured on synthetic requests with the old run C checkpoint; `time` is derived from `level` there. A retrained model is unmeasured.
- **gliclass backend** runs (16 of 16) but a route takes 21 to 28 s on this CPU: use it only with a request timeout near 60 s. The vci-m and vci-l CPU speeds are measured now; GPU speeds remain estimates.
- **Verification** sees only changes the harness itself writes; a file changed by a shell command or by an app with direct file access is not verified by this path.
