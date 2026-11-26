# Full live end-to-end run (partial notes, written as the run proceeds)

Date: 2026-11-25. Branch recovery/stabilise, after commit 7c9c330. `npm run build` done first (19 s, clean).
Machine: Intel Core 5 210H, 8 cores / 12 logical, no dedicated GPU. CPU load at start 29 percent. Temperature: not readable (no ACPI thermal zone exposed).

## Throttle settings used
- llama-server started by hand (not through start-llama-server.ps1, which uses 6 threads at normal priority): `-t 4 -tb 4 -c 8192 -b 256 -ub 128 --parallel 1`, priority BelowNormal, `--jinja --reasoning off`, model Qwen3.5 4B Q4_K_M. The stack then reuses the listener.
- Gateway and harness node processes set to BelowNormal after start.
- One heavy process at a time; llama-server stopped while waiting on other work; 60-90 s pause between prompts.

## Log

### Finding F1 (found at harness start, before any prompt): auto-connect probes login-gated agents on every start
`packages/server/src/start.ts` (~l.213-232): unless `HARNESS_NO_SCAN=1`, every start runs `connectAll` over every scanned CLI agent, which sends a REAL small prompt to each (claude-code, agy, vibe, aider, opencode, cline daemon...). On my first two harness starts this happened before I could stop it (I had stripped API-key env vars, but not the agents' own logins). Observed afterwards: claude-code "not signed in", Antigravity (agy) "connected" over ACP, Mistral Vibe "connected", OpenCode/aider/auto-vibe "testing" (killed mid-probe). I killed the harness and all leftover agent processes (cline hub daemon, vibe, aider, opencode children) and restarted with `HARNESS_NO_SCAN=1`. The only candidate the router then had was Antigravity (login-gated Gemini/Claude models), so I backed up `~/.harness/cli-connections.json` (the copy is already post-probe) and emptied `agents` so only agents I connect by hand are routable. Owner rule "no login-gated CLIs" was therefore violated by up to one small probe prompt per agent by the product's own startup, not by my test prompts. Not fixed in code (design decision: opt-in per agent, or a startup flag default); reported.

### Setup facts
- Harness on 4747 started by hand (workspace = scratchpad ws1, data dir in scratchpad, real HOME, PATH reduced to system + node + opencode wrapper + aider dir, API-key/token env vars stripped, `HARNESS_NO_SCAN=1`), BelowNormal.
- OpenCode connected by hand via `POST /api/router/connections/command {command:"opencode"}`: connected via CLI-HEADLESS, 301 s proof (5 min), "edited files itself" -> needs direct file access allowed. (Earlier ACP proof was not selected this time.)
- Other agents on the machine kept spawning node processes during the run (CPU shared).

## Prompt 1 attempt A (bug fix, `average()` off-by-one + failing node test), direct file access OFF, cold llama-server
- Brain: `timeout` at 25 s in the Gateway diagnostics file (cold prefill after I restarted llama-server; documented earlier). The harness UI/status reports the cause as `unreachable` (failureCauses {"unreachable":1}) although the plugin file says `timeout`: cause code mismatch (harness collapses worker timeout into "unreachable").
- Router: "No model can take this step. Left out: not connected (no proved way in) (14) ..." -> task SUSPENDED, no agent run, no files. Reason: OpenCode's proven way edits files itself and direct access was off. 36 s wall, CPU 58-71 percent during the brain call.

### Finding F2: unconnected, login-gated agent used by the router (my prompt 1 reached Antigravity)
Prompt 1 attempt B (brain warm): brain decided `bug_fix / medium / execute (only_option)` in 4.8 s. Router picked OpenCode default (headless, snapshot between); it failed in 1.6 s with `busy` (the CLI's usage text was captured as the error: "...are not explicitly denied (dangerous!) [boolean] [default: false] --mini ..." = `opencode --prompt` is not a one-shot mode: the `--prompt` way my manual "connect" found is the TUI flag, a bad way). Fallback 1 re-ranked at level "hard" and `ModelRouter.rank` (router.ts ~l.485) offers EVERY pool model of EVERY agent whose access is `login` (no connection proof needed; "not used yet" gives +4), so it picked `antigravity-cli / claude-opus-4-6-thinking over acp`: a real prompt went to the owner's Google-login-gated Antigravity (56.9 s, outcome pass/unverified). That is the owner's "no login-gated CLIs" rule broken by the product's own fallback, not by explicit choice. After this I backed up `~/.harness/model-pool.json` (copy in scratchpad) and cut it down to the opencode agent only; both ~/.harness files are restored at the end. Not fixed in code (policy decision: should `login`-access models be routable without a connected proof? opt-in per agent needed).

## Prompt 2 (small feature: `median()` + tests, ws2), pool restricted to opencode, opencode way hand-edited to `run -m opencode/deepseek-v4.1-flash-free`
- Brain (warm): feature_development / medium / execute, reason only_option, 5.2 s. Router: OpenCode default (headless, acts itself, snapshot/diff). Agent ran 89 s, wrote src/stats.mjs + test/stats.test.mjs ITSELF (harness did not write; direct access ON). `node --test` after: 7 pass, 0 fail (I ran it; the agent also reported running it).
- Task record COMPLETED, attempts 1, fallbacks 0, **verification "not-applicable"** (no build/test command was run by the harness, so no repair round was possible). Outcome ledger: pass, errorClass none (RLVR progress counts it as uncredited pass: unverified). Wall 102 s, CPU 1-46 percent (the heavy part was network-bound OpenCode, llama idle).
- Weak spot W1: with an "acts itself" way the harness-owned write + verify + repair loop of the flow is skipped; the verification stage is not-applicable unless a verify command is given.

## Prompt 3 (ambiguous: "make the stats thing better", ws2)
- Brain: intent unclear / level none / needs_information (ambiguous_request), 5.2 s: CORRECT classification, but the harness treats it as "advisory only, the router still tries". Router ranked easy, ran OpenCode default (headless): it guessed, added sum/min/max/range/mode + tests (15 tests pass after, 203 s, CPU 1-65 percent). Task COMPLETED, verification not-applicable, no clarifying question was ever shown to the user.
- Weak spot W2: the brain's needs_information is not enforced for an ambiguous request; the agent made unrequested changes in 2 files (snapshot/diff reported them, nothing to roll back automatically).

## Prompt 4 (brain unavailable: llama-server stopped, "add variance(nums) + test", ws3)
- Brain: `unreachable` after 2.2 s (cause code correct this time; connection refused), "rule-based routing used". Rule router rated it "easy" (it is a medium feature), picked OpenCode default. Agent wrote both files itself (191 s); 20/20 tests pass (I ran them). Task COMPLETED, verification not-applicable, fallback counter 1 (failureCauses unreachable:1). Fallback itself works; level is under-rated.

## Summary table
| # | Prompt | Brain (intent/level/decision, ms) | Cause on fallback | Agent | Who wrote files | Build/test | Repair rounds | Task record | RLVR/outcome | Wall | CPU seen | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1a | bug fix average() | cold llama: no decision | timeout 25 s (plugin file) / harness shows `unreachable` | none (no connected way: acting way, direct access off) | nobody | n/a | 0 | SUSPENDED | none | 36 s | 58-71% | FAILED (cold start + refusal) |
| 1b | same, retry | bug_fix/medium/execute (only_option), 4.8 s | none | OpenCode default (failed `busy` in 1.6 s: bad `--prompt` way), then **Antigravity Opus 4.6 (login-gated, unintended)** and OpenCode Beam Free | agent itself (agy answered, file fixed; one harness "Refused" on its `cd && npm test`) | tests 2/2 pass (my check) | 0 | COMPLETED, attempts 2, fallbacks 1, verification not-applicable | 3 outcome rows: fail busy, pass (agy), pass unverified | 75 s | 94-100% | WORKED but broke the no-login rule (F2) |
| 2 | feature median() | feature_development/medium/execute, 5.2 s | none | OpenCode (run -m free model, hand-edited way) | agent itself | 7/7 pass | 0 | COMPLETED, verification not-applicable | pass | 102 s | 1-46% | WORKED (harness did not write/verify) |
| 3 | ambiguous | unclear/none/needs_information, 5.2 s (correct) | none | OpenCode | agent itself (unrequested edits) | 15/15 pass | 0 | COMPLETED | pass | 203 s | 1-65% | brain right, product ignored it (W2) |
| 4 | brain down | none | unreachable 2.2 s | OpenCode | agent itself | 20/20 pass | 0 | COMPLETED | pass | 204 s | 0-85% | WORKED (fallback ok) |

## Not exercised (honest)
- Harness-owned file writing (Write/Edit tool_use executed by the harness), harness build/test verification, and the repair round never ran: the only routable agent here had an "acts itself" headless way. The stand-in/ACP route that would exercise them (OpenCode ACP, Aider on the local endpoint) could not be connected in isolation because the only product path that proves a pool agent is `connectAll`, which probes every scanned login-gated CLI. BotPsy 0.8B fallback brain model not run. UI-driven prompt not sent (UI only screenshotted: session list shows the router/auto sessions). Task-record "COMPLETED" with verification "not-applicable" despite tests that I confirmed pass.

## Findings and root causes
- F1 startup auto-connect probes every login-gated CLI (start.ts); only `HARNESS_NO_SCAN=1` avoids it, and it also disables scanning/ready sessions. Needs an opt-in/allowlist.
- F2 `ModelRouter.rank` admits `login`-access pool models of unconnected agents at the fallback "hard" level (agy, codex, claude). Needs a connected-proof/consent gate.
- F3 `POST /api/router/connections/command` registers the CLI as `auto-<name>`, which never matches the pool agent id, so a hand-added CLI is not routable; and its probe chose `opencode --prompt` (the TUI flag, not `opencode run`), which "connected" after a 301 s timeout-like run. Discovery picks a bad way for OpenCode headless.
- F4 cause-code mismatch: the plugin diagnostics file records `timeout` while the harness status shows `unreachable`.
- F5 cold llama-server: first brain call after a (re)start exceeds the 25 s worker timeout (known); the warm-up call at settings-save did not prevent it (warm-up reported ok in 3-10 s, but the first real decision still timed out when llama had been restarted shortly before).
- F6 stack.mjs reports a recorded llama pid as "started by the stack" although the process is gone (stale pid 23824 in stack.pids.json); harmless but misleading.
- No browser tab/window opened by itself during the run (HARNESS_NO_OPEN=1 and BROWSER=none were set, so this does not prove the pop-up fix; the Browser pane already held a tab on 127.0.0.1:4747 when I looked, origin unknown, probably the earlier lost run).
- No code was changed by me (no fix applied; all findings are design-level), so no tests were run.

## Throttle settings used
llama-server Qwen3.5 4B Q4_K_M: `-t 4 -tb 4 -c 16384 -b 256 -ub 128 --parallel 1 -ngl 0 --jinja --reasoning off`, BelowNormal; Gateway/harness BelowNormal; one heavy process at a time; llama stopped during the OpenCode connect proof and for prompt 4; 60-100 s between prompts; max 4 prompts (+1 cold-start retry). CPU sampled every 5 s; it hit 94-100% for ~35 s during prompt 1b (llama prefill plus other agents' processes on the machine), never >85% for a full minute, so no 5-minute pause was triggered. Temperature not readable on this machine.

## Cleanup
Harness, Gateway, llama-server stopped; ports 4747/18890/8089/8090 verified closed. `~/.harness/cli-connections.json` and `model-pool.json` restored from backups taken after my first (unintended) probes; scratch workspaces, logs and backups remain in the session scratchpad. Nothing committed. Leftover cline daemon (pid 22016) belongs to another agent's run (realcli temp dir) and was not touched.

## What remains
Opt-in connect and a router consent gate (F1/F2); fix discovery of OpenCode headless way and the `auto-` id (F3); enforce needs_information (W2); run verification for acting agents or surface "unverified" prominently (W1); re-run with a harness-owned-write agent (OpenCode ACP, Aider local) for the write/verify/repair loop; BotPsy fallback brain; UI-driven prompt.

## 2026-11-26 re-run on the rebuilt code (live, STOPPED EARLY by the coordinator: token limit)

Setup: `npm run build` clean. Qwen3.5 4B llama-server `-t 4 -tb 4 -c 16384 -b 256 -ub 128 --parallel 1`, BelowNormal; Gateway via `stack.mjs --no-llama --no-harness` (healthy 119 s, brain ready 121 s later); harness on 4747 started by hand, scan ON, scratch data dir and workspace, real HOME, key/token env vars stripped, aider pointed at the local endpoint through OPENAI_API_BASE / AIDER_* variables.

### Verified live
- API without token: 401. With the data dir's api-token: works. `/api/openclaw/check`: plugin reachable, health ok, warm-up ok (5.9 s).
- F1 fixed: empty consent list, all 15 agents `not tested` (the stored "connected" records, agy included, were dropped), no recent pool probes. Process watcher saw only --version / --help / model listings (plus agy's own background updater) from scanned agents; no prompt-bearing command and no ACP session before consent.
- F2 fixed (ranking preview, all three levels): only OpenCode candidates; the others left out as "no proved way in"; Aider left out because its way may edit files and direct access is off for it.
- Consent flow: test without `confirm` returns the spend text; `confirm:true` for opencode and aider only.
- OpenCode connected over ACP, own changes refused (harness-owned writes), 33 s, deepseek-v4.1-flash-free. Four `opencode serve` ways failed first with "Free usage exceeded".
- Aider 0.86.2 connected headless (`--dry-run`, 65 s); llama-server log shows it served the request (local model). The connection record does not mark it as local ("doesn't report which model").

### Prompt 1 (bug fix, failing test): INCOMPLETE
- A first send without `providerId` failed at once: an API-created session defaults to Anthropic ("needs an API key"), not the router. Resent with router/auto (mode acceptEdits).
- Routed to OpenCode `opencode/beam-free` over ACP. First answer at 47 s: an `Edit` on src/stats.mjs with the right fix, but the harness tool result was an error (83 chars; cause not read, possibly the read-before-edit rule). Turn 2 was still streaming thinking at 337 s when the run was stopped. File unchanged; task record left RUNNING in the scratch data dir. No verification or repair ran.
- Brain decision for this prompt was not inspected.

### NOT done
Verification and repair round; prompt 2 (ambiguous, needs_information); prompt 3 (web UI in the browser); prompt 4 (brain down / warming up); BotPsy fallback model.

### Code changes
None. No tests run.

### Cleanup
Harness, Gateway, llama-server, CPU sampler and process watcher stopped; ports 4747/18890/8089/8090 confirmed closed. `~/.harness` JSON files restored from the pre-run backup and compared equal; `agent-consent.json` (did not exist before) removed. CPU never stayed above 85 percent for 60 s. Logs and backups are in the session scratchpad. Nothing committed.
