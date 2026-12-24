# CLI connections: research, diagnosis, fixes (2026-11-25)

Labels: unit / mock / local live / real external app / real internet. Results: PASS / FAIL / NOT TESTED / BLOCKED.
Cost rule kept: no prompt was sent to any paid or login-gated agent; every API-key/token variable was removed from the test processes; only OpenCode's free Zen models were prompted. No local llama-server was started (Aider's headless path was NOT TESTED, see below).

## 1. Research (real internet, fetched 2026-11-25)

| Topic | Finding | Source |
|---|---|---|
| ACP agent list | agentclientprotocol.com lists 51 agents. Launch lines given: `imagera-code acp`, `mercury acp`, `octomind acp`, `raven acp`, `raxol acp`, `zen --acp`, `cuga-acp`. Claude (Zed SDK adapter), Codex (`codex-acp` adapter), Pi (`pi-acp`) go through adapters. Gemini CLI, Goose, OpenCode, Copilot, Qwen Code, Cline, Hermes, Mistral Vibe, Kimi, Kiro, Augment, Junie, Cursor, Droid are listed without a launch line on that page. | https://agentclientprotocol.com/overview/agents |
| OpenCode | `opencode acp` over stdio. Auth: `opencode auth login` first (`auth_required` error otherwise). ACP config options: `model`, `effort`, `mode` (= visible primary agents); `session/set_mode` also switches agent. Sessions need absolute `cwd`. One prompt per session at a time. Custom agents come from config (`agent` key in 1.x; the current docs show a V2 form with `agents`/`system`/`permissions`). Built-in `plan` agent "explores and plans without editing". | https://opencode.ai/docs/acp/ , https://opencode.ai/docs/agents/ |
| Gemini CLI | `gemini --acp` (docs page does not mention `--experimental-acp`; the 0.67 help says "deprecated, use --acp"). Gemini CLI was replaced by Antigravity CLI for unpaid/Google One users on 2026-06-18 per the docs page. | https://geminicli.com/docs/cli/acp-mode/ |
| Goose | `goose acp` (stdio), optional `--with-builtin`; HTTP/WebSocket is `goose serve`. | https://block.github.io/goose/docs/guides/acp-clients (via search results; page itself 404 on one path), https://www.mankier.com/1/goose-acp |
| Copilot CLI | `copilot --acp` ACP server. | https://docs.github.com/en/copilot/reference/acp-server (search result) |
| Codex | `codex exec` headless: `--json` (JSONL events), `--sandbox read-only/workspace-write/danger-full-access`, `-o/--output-last-message`, `--output-schema`. `codex app-server` (experimental, `--listen stdio://`). No `codex mcp-server` on the fetched page (only `codex mcp` managing entries); ACP only via the `codex-acp` adapter. | https://learn.chatgpt.com/docs/developer-commands?surface=cli |
| Aider | `--message/-m`, `--message-file/-f`, `--yes` (the page documents `--yes`, not `--yes-always`), `--no-stream`, `--no-auto-commits`, `--dry-run`. Python API unsupported. | https://aider.chat/docs/scripting.html |
| Others | Qwen Code 0.x help lists `--acp` only (measured). Auggie `--acp`, iFlow `--experimental-acp`, Cline `--acp`, Hermes `acp`, Mistral Vibe `vibe-acp` (measured on this machine). | local `--help` transcripts, tests/fixtures/help |

## 2. Diagnosis of what this machine discovers (real external apps, local live, read-only: `scripts/live/cli-handshake.ts`, no prompt sent)

`POST /api/router/scan` (isolated server on 4852) returns 29 entries. CLI rows, raw transcripts in `tests/fixtures/acp/*.log` (user name redacted):

| Entry | Installed | Ways Harness-Studio builds from its help | ACP handshake (initialize + session/new) | Why not connected / status |
|---|---|---|---|---|
| OpenCode 1.19.5 | yes (npm .cmd) | serve (tools off), ACP, headless | OK 4.9 s, 83 models, modes build/plan | Connected. Zen free allowance flaky: serve way fails "Free usage exceeded, subscribe to Go" (D-2). PASS (connects) |
| Goose | yes | ACP, headless | OK 2.8 s, 192 models | Connection possible; model needs provider config. NOT TESTED beyond handshake (provider login) |
| Qwen Code 0.x | yes | 5 ways | OK 9.9 s with `--acp` | Was broken by us: `--experimental-acp` never answered `initialize`. FIXED (flag chosen from help). Prompting needs Qwen login: NOT TESTED |
| Copilot CLI | yes | headless (no read-only mode) | OK 22 s, 2 models | Handshake works; prompts need Copilot subscription: NOT TESTED. Old 60 s initialize limit would have cut it (67 s cold on another run): FIXED |
| Gemini CLI | yes | 2 ways | FAIL 4 s "Gemini API key is missing or not configured." | Needs login/API key (and is superseded by Antigravity for free users). Flag problem ours: help lists both `--acp` and deprecated `--experimental-acp`. FIXED. NOT TESTED beyond handshake |
| Antigravity CLI (agy) | yes | 5 ways | initialize OK; session/new FAIL 34 s "Failed to start Antigravity conversation" | Needs Google sign-in (login-gated). NOT TESTED |
| Auggie | yes | 2 ways | FAIL "Authentication required ... run `auggie login`" | Login-gated. NOT TESTED |
| iFlow | yes | 2 ways | FAIL "Authentication required" (`isAuthenticated:false`) | Login/API key. NOT TESTED |
| Cline 3.0.75 | yes (.cmd shim of a no-extension script) | 0 | OK 5 s, 314 models, modes plan/act | Connects at protocol level. Shim launch works after unwrap fix. Model/provider needs Cline account: NOT TESTED |
| Hermes 0.23 | yes | 0 | OK 35 s | Slow cold start (inside new 150 s limit). Provider setup: NOT TESTED |
| Mistral Vibe | yes | 0 | OK 24 s (adapter `vibe-acp`) | Needs Mistral key: NOT TESTED |
| Claude Code / Codex (CLI) | yes | 5 / 4 headless ways | no ACP in the CLI | Paid/login: NOT TESTED. ACP adapters `claude-code-acp`, `codex-acp`: NOT INSTALLED |
| Aider | yes | headless (no read-only mode) | no ACP | Needs a model; free local run (llama-server on 8091) NOT TESTED in this pass (time) |
| freebuff, auto-vibe | yes | headless | no ACP | Login/paid: NOT TESTED |
| cursor-agent, amp, droid, crush | no | | | NOT INSTALLED |

Desktop apps (chatgpt, claude, codex-desktop, copilot, vscode, ollama, ...) are the desktop agent's scope, not this document's.

## 3. Defects that were ours, and fixes

| # | Defect | Fix | Test |
|---|---|---|---|
| C-1 | `--experimental-acp` sent to Qwen Code (`initialize` never answered); Gemini preferred the deprecated flag. | `acp.alt` spellings; `chooseAcpArgs`/`listsFlag` pick the flag the version's own help lists (whole-word match, so `--acp` is not found inside `--experimental-acp`). agents.ts | tests/cli-connections.test.ts (recorded `gemini --help`, `qwen --help`) |
| C-2 | `initialize` limit 60 s; npm agents start cold in 40-70 s (Copilot 67 s, Gemini 39 s, Hermes 35 s). | `INITIALIZE_MS = 150 s`. acp.ts | handshake runs above |
| C-3 | npm `.cmd` shims launched through cmd.exe (quoting, `spawn EINVAL`); Cline's shim points at an extension-less script. | `unwrapShim` runs `node <script>` / the `.exe` directly; also applied to ACP commands. agents.ts | tests/connect.test.ts |
| C-4 | Mode switching only used `session/set_mode`; OpenCode lists agents as a `mode` config option. | AcpClient records `modes`, uses `session/set_config_option` when the agent has a mode option, refuses unlisted modes. acp.ts | tests/cli-connections.test.ts (replayed transcripts) |
| D-1 | Plan mode over ACP: model answers "plan only, approve and I'll apply it". Reproduced 2026-11-25: `plan` mode gives "I can't write files in plan mode..." for a one-line tool_call request, `build` gives the `<tool_call>` in 12 s. | (a) acp-brain selects the lean-config agent `vel-brain` (no plan reminder, "you have no tools" prompt) and falls back to `plan` only where it is not listed; (b) the connection proof for CLI-ACP needs two fresh live sessions each answering with the right command, and an answer without a command fails the way so the next way is tried. connect.ts, agents.ts, acp-brain.ts. A first version denied every tool in the agent's `permission`; that made OpenCode 1.19.5 never answer (90 s, no events), so the deny list was dropped (the ACP client already refuses all non-read requests). | tests/cli-connections.test.ts, tests/connect.test.ts (existing) |
| D-3 | `askOpenCode`/`json()` only had a socket idle timeout and per-iteration deadline check, so a server that trickles or stalls could keep a call far past `timeoutMs` (poll 30 s + status 30 s + cleanup 60 s after the deadline). | Whole-request timer in `json()`; polls bounded by the remaining deadline; abort/delete cleanup 5 s. opencode-server.ts. Not reproduced against a local inline provider (none running), mechanism reproduced with a trickling server. | tests/opencode-server-timeout.test.ts |

## 4. End-to-end evidence (real external app, free model, disposable project outside the repo)

`npx tsx scripts/live/real-apps.ts --agent opencode --port 4852`

- Before the fixes today (run 1, old plan mode, Zen flaky): connect took 820 s: LOCAL-HTTP failed 4x "Free usage exceeded", CLI-ACP failed 2x "No answer" at 300 s each, fell to CLI-HEADLESS "no read-only mode" which the router then refused for harness-owned writes. Stages R8-R16 FAIL. (Environment D-2 plus the plan mode problem.)
- After the fixes: see section 5.

Scratch outputs I left (mine, untracked): `.tmp-cli-handshake/` in the repo root (raw help/ACP logs of the diagnosis), `scripts/live/cli-opencode-{mode,prompt,config}.ts` (probes).

## 5. Result of the re-run

Three real runs after the changes (real external app, OpenCode free Zen models, disposable project in the OS temp folder):

| Run | vel-brain permissions | Connect (R5) | Task result |
|---|---|---|---|
| 1 (before) | plan mode | 820 s, via CLI-HEADLESS | FAIL: router refused, no write (D-1) |
| 2 | none (no `permission`) | PASS 57 s via CLI-ACP (two samples), model deepseek-v4.1-flash-free | PARTIAL: file changed and `node --test` passed, but OpenCode edited the file itself ("Ran node --test: both tests pass", no harness Write): R9 FAIL, R10/R11 PASS, R12 PASS (abort), R14/R15 FAIL (R15: model answered in its own DSML tool syntax, not `<tool_call>`) |
| 3 | edit/bash/webfetch/task = `ask` (current code) | PASS 64 s via CLI-ACP, model big-pickle | FAIL: the model answered "I'll explore the workspace..." and ended the turn with no command; no write (R9-R11 FAIL). R12-R16 not collected before this document was written |

Reading: the CONNECTION is fixed (57-64 s over ACP, two live samples, instead of 820 s via a way the router then refuses). The TASK is not yet reliable: it depends on which free model OpenCode picks (deepseek-v4.1-flash-free did the work but by itself; big-pickle stalled on an intent sentence). Plan mode was reproduced as the cause of "can't write in plan mode" (20 s answer) and is no longer used. Whether `ask` makes OpenCode request permission (so the client's refusal pushes the model back to `<tool_call>`) was not shown on a model that completes the task; the deny-list variant is known to hang. D-1 status: PARTIALLY FIXED (connect proof + agent selection), task-level end to end NOT PASSING. R14 ("serve process killed") fails because the ACP way, not `opencode serve`, is in use, so the script's kill finds the wrong process (script issue; also its final cleanup hit EPERM on the temp folder while OpenCode still held it).


## 6. What remains

- D-1 task-level: make a reply that only states intent ("I'll explore...") count as a failed step when no command follows, and re-run with a model that completes the task; verify `ask` vs a tools-off server way once the Zen allowance recovers (D-2).

- Login/paid agents (Claude Code, Codex, Gemini, Copilot, Antigravity, Auggie, iFlow, Qwen, Cline, Mistral Vibe, Hermes, Goose providers): NOT TESTED by design; user tests last. Their handshakes are recorded above.
- Aider against a local llama-server (port 8091): NOT TESTED in this pass.
- ACP adapters for Claude Code and Codex (`claude-code-acp`, `codex-acp`) are not installed; the product does not offer to install them.
- OpenCode's V2 agent config (`agents`/`system`/`permissions`) in current docs differs from 1.19.5's accepted `agent`/`prompt`/`permission`; revisit when OpenCode is upgraded.
- OpenCode ACP turns can continue after the answer with an auto-generated summary block ("## Objective ...") appended to the output; the `<tool_call>` comes first and is parsed, but the turn takes longer to end (seen up to 45 s+).
- Free Zen service answers intermittently (hangs of 60-100 s seen for several agents including the stock `build` agent).
