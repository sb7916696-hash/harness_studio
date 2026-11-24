# Real AI application testing (zero-cost only)

Date: 2026-11-23/24. Branch recovery/stabilise. Scripts: `scripts/live/real-apps.ts` (product path, port 4852, isolated data dir/workspace/project),
`scripts/live/local-model.ts` (real agent CLIs against a local llama-server on port 8091, BotPsy 0.8B Q8). Both strip every `*_API_KEY/_TOKEN/_SECRET` and
`ANTHROPIC_*` variable from the process before anything starts; both used disposable projects under the OS temp dir and removed them. Servers started by me
(harness on 4852, llama-server on 8091, `opencode serve`) were stopped; ports 4852/8091 are free.

Classes: unit / mock integration / local live / real external app / real internet. A real external app on a free-tier model is "real external app" (it reaches
OpenCode Zen's free tier over the internet); the local-model tests are "local live" + "real external app" (the agent binary is real, the model is local).

## Cost and permission boundary observed
- Only OpenCode Zen models the pool marks `access=free` were allowed (11 listed, `usable non-free = 0`, test R4). Paid Zen models (442), and OpenRouter/Groq/Google keys in this shell's environment, were not used (keys removed from the test process).
- No desktop window was touched; desktop consent stays OFF. No paid or login-gated app received a prompt.
- One thing to know: OpenCode's `auth.json` holds an `opencode` API key. Free-named models are free-tier; I never selected a non-free model.

## Discovery (read-only; `scripts/scan_check.ts` and `POST /api/router/scan`, `GET /api/inventory`)
29 entries. CLI, CONNECTABLE: Aider (headless), Claude Code (headless), Codex CLI (headless), Qwen Code (headless), vibe (headless); ACP: Antigravity CLI (agy), auggie, cline, Gemini CLI, Copilot CLI, Goose, Hermes Agent, iflow, Mistral Vibe, OpenCode. Freebuff CLI UNCONNECTABLE (no usable mode). Desktop NEEDS_CONSENT: Antigravity, ChatGPT Desktop, Codex desktop, Freebuff desktop, Gemini desktop, Microsoft Copilot, OpenCode desktop. UNCONNECTABLE: Antigravity IDE, VS Code, Claude Desktop, Ollama (not installed), LM Studio, llama.cpp on 8080/8081, Jan, GPT4All, vLLM-style 8000 (nothing listening). Models: 723 rows (claude-code 4, codex 319, opencode 400). Local files: 6 GGUF models on disk (8 GB), none served until I started llama-server on 8091.
Versions (read-only `--version`): aider 0.86.2, goose 1.57.0, opencode 1.19.5, llama-server b10991.

## Results

| ID | Feature | Env / config | Steps | Expected | Actual | Evidence | Duration | Class | Status |
|---|---|---|---|---|---|---|---|---|---|
| D1 | App discovery | scan_check.ts, real PATH/registry | run script | list installed apps, connectability | 29 entries, as above | `scan_check` output | 108 s | local live | PASS |
| D2 | `POST /api/router/scan` + `GET /api/inventory` over HTTP on :4852 | isolated harness | scan, poll, inventory | 29 entries, headline | scan 11.7 s, inventory 33.6 s, "This computer can reach 8 models ..." | real-apps.ts R1/R2 | 45 s | local live | PASS |
| R4 | Router only allowed free models for OpenCode | pool refresh | list pool | no non-free usable | 85 listed, 11 free, 0 non-free usable | R4 | 4-13 s | real external app | PASS |
| R5 | Connection proof, OpenCode, free model `opencode/deepseek-v4.1-flash-free` | 5 runs | `connections.connect(force)` | connected through a safe way | Run 2 and 6: connected via CLI-ACP (36-41 s proof). Runs 3 and 5: ACP proof rejected ("Answered without a command: ... plan mode is active ... Approve and I'll"), fell to CLI-HEADLESS "no read-only mode" (22-35 s). LOCAL-HTTP (`opencode serve`, tools off, the designed first rung) failed every time: "Free usage exceeded, subscribe to Go" (4 free models tried, 5-20 s each). Proof takes 80-140 s | `conn.tried` dumps | 80-140 s | real external app | PASS (connects) but see D-1 |
| R6-R11 | End to end task: prompt -> router -> OpenCode -> harness write -> `node --test` (add `mul` to src/math.mjs) | router/auto, harness-owned writes ON | send prompt to session | Write/Edit tool_use executed by harness, file changed, tests pass | Run 2 (ACP): routed and answered in 40 s but the model emitted Bash + ExitPlanMode, no Write; file unchanged; tests fail. Run 6 (ACP, after a stronger prompt, later reverted): model tried its own Edit, "Plan mode is blocking edits ... here is the plan for approval", no Write (101 s). Runs 3 and 5 (headless way that edits itself): the router refused honestly: "No model can take this step. Left out: would edit files itself, and direct file access is off (1): OpenCode." | `--- blocks ---` dumps in run output, `$TMP/ra/run*.txt` | 40-101 s | real external app | FAIL (defect D-1) |
| R12 | Abort mid-turn | same | send long task, wait 4 s, `POST /abort` | session stops | busy before = true, abort 200, idle in 1.5 s | R12 | 5.7 s | real external app | PASS |
| R13-R16 | Kill the agent server, then new task (reconnect) | same | kill `opencode serve` tree, send task | respawn and write | R13 found pids; R14 a process still matched after the kill (a server for another run, not analysed); R15/R16 failed with the same plan-only answer ("Approve and I'll apply the edit") | run2 output | 50 s | real external app | FAIL (same cause as R6-R11; the reconnect itself could not be isolated) |
| L1 | llama-server BotPsy on 127.0.0.1:8091 | `--alias botpsy -c 8192` | start, GET /health, chat completion | ok | `{"status":"ok"}`, completion works (reasoning model) | llama.log | load ~60 s | local live | PASS |
| L2 | Aider (real CLI) through the harness's headless transport `runHeadless` (inline way) -> local BotPsy, add `mul` in a disposable project | `--model openai/botpsy`, OPENAI_API_BASE=127.0.0.1:8091/v1, keys stripped | run, then `node --test` | edit applied, 2 tests pass | exit 0, `export function mul` added, `node --test` 2 pass 0 fail. A first run without the inline way FAILED: Aider was handed a pointer to a task file and wrote a bogus `path/to/harness/tasks/...md` inside the project (the agent edits files itself, no harness-owned write) | local2.txt | 50.5 s (first run 120 s) | local live + real external app | PASS |
| L2b | Same Aider run directly by CLI | same | `aider --message ... --yes-always` | same | PASS, 73 s, tests 2 pass | aider.txt | 73 s | real external app | PASS |
| L3 | Abort mid-run, Aider process tree | `runHeadless` + AbortSignal | start long task, abort after 8 s | all aider processes gone | 3 processes before, 0 after, stream ended | L3 | 17 s | real external app | PASS |
| L4 | OpenCode LOCAL-HTTP (`askOpenCode`) with an inline local provider `llama/botpsy` (OPENCODE_CONFIG_CONTENT) | tools off, local server | send Write task | tool_call reply from local model | Timeout after 240 s, no model reply, provider null. Cause not established (inline provider needs `@ai-sdk/openai-compatible`, possibly not installable/loadable offline; or the local reasoning model did not finish). Not a proven product defect | local2.txt | 240 s | real external app | FAIL (inconclusive) |
| T1 | Unit tests touched | `vitest run tests/brief.test.ts tests/acp-brain.test.ts` | run | pass | 5 pass | vitest output | 35 s | unit | PASS |

NOT TESTED, with reason: Claude Code, Codex CLI, Gemini CLI, Qwen Code, Copilot CLI, Goose, Hermes, iflow, cline, auggie, Mistral Vibe, vibe, agy (need paid quota or a login that I cannot confirm is free; Goose/Aider/others could be pointed at the local server, only Aider was, since the instruction allowed a free subset and each extra agent needs its own provider config). Goose through the local server: NOT TESTED (time). All desktop apps (ChatGPT, Codex desktop, Gemini desktop, Antigravity, Copilot, Freebuff, OpenCode desktop): NOT TESTED, needs desktop consent. Session resume/reconnect for ACP/PTY agents: NOT TESTED.

## Defects found
- D-1 (ACP brain mode, `router/acp-brain.ts:176` `setMode("plan")`, with `cli-text.ts` prompt): over ACP, OpenCode's plan mode makes models answer with a plan and ask for approval instead of emitting `<tool_call>`s, or use their own Edit (denied). The connection proof is one sample and sometimes passes, so a "connected" ACP way can then fail every real task. Removing plan mode is not a fix: the agent then edits files itself (router refuses it with harness-owned writes ON, run 4). A stronger prompt ("plan mode only limits your own tools; never ask for approval") did not help (run 6). I reverted both experiments; no source change remains. A real fix needs a design decision (for example require the proof to pass twice, or prefer the LOCAL-HTTP tools-off way and report ACP as unreliable for agents with an enforced plan mode, or treat a reply without commands after "plan"/"approve" as a failed step and retry). Owner of acp/router decisions should pick.
- D-2 (environment, not a code defect): OpenCode Zen free allowance was exhausted for the free models at test time ("Free usage exceeded, subscribe to Go"), so the designed tools-off LOCAL-HTTP route could not be exercised on a real model. My own repeated proof prompts (about 10 free-tier calls) may have contributed.
- D-3 (minor): `askOpenCode` did not return for a long time in one earlier run of `local-model.ts` (first version; the script itself hung past its 240 s timeout; the second run returned at 240 s with "stopped"). Worth a look by the owner of `opencode-server.ts`; not reproduced reliably.
- Script-only notes: in `real-apps.ts` the proof's `answeredModel` carries a parenthetical ("(requested; ...)") that my first cost guard misread; fixed in the script.

## Needs the user's permission to test
1. Paid or quota apps over CLI: Claude Code, Codex CLI, Gemini CLI, Qwen Code, Copilot CLI, Goose, Hermes, iflow, cline, auggie, Mistral Vibe, agy (each sends real prompts against their account).
2. Paid OpenCode Zen models (this machine has an OpenCode API key), and the OpenRouter/Groq/Google keys present in the shell environment.
3. All desktop apps (needs desktop consent ON and UI control): ChatGPT, Codex desktop, Gemini desktop, Antigravity, Copilot, Freebuff, OpenCode desktop.
4. More free-tier usage of OpenCode Zen after its allowance resets (to re-test the LOCAL-HTTP route and the D-1 fix).
5. Pointing additional agent CLIs (Goose, OpenCode with a custom provider) at a local server needs an agreed config approach; a larger local model than BotPsy 0.8B for meaningful coding results.

## Re-run
`llama-server -m D:/models/botpsy-0.8b/botpsy-0.8b-q8_0.gguf --host 127.0.0.1 --port 8091 -c 8192 --alias botpsy`, then `npx tsx scripts/live/local-model.ts`; `npx tsx scripts/live/real-apps.ts [--quick]` (free OpenCode models only; about 2-10 minutes).
