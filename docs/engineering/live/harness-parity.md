# Harness parity with Claude Code's documented behaviour

Date: 2026-11-25. Branch `recovery/stabilise`. Scope: `packages/harness` (agent loop, tools,
CLI `thevel`, REPL, commands, hooks, memory, settings). Web search/fetch/crawl tools, `net/**`,
`permissions/**`, `packages/server` and `packages/web` were other agents' areas and were not edited.

## Clean-room statement

Built from Anthropic's public documentation, the harness's own tests and `--help` output only.
No leaked, decompiled or unpacked Claude Code code was searched for, read or used, and nothing was
copied from `claude.exe`. No open-source harness code was copied either; no licence needed recording
(existing OpenCode MIT note in `THIRD_PARTY_NOTICES.md` is unchanged, nothing new was added to it).

## Sources and retrieval

Fetched in this pass (2026-11-25, page text read through a summarising fetcher, no quotes kept):

| Page | URL |
|---|---|
| Slash commands | https://code.claude.com/docs/en/slash-commands |
| Hooks reference | https://code.claude.com/docs/en/hooks |
| CLI reference | https://code.claude.com/docs/en/cli-reference |

Rows below that cite other pages (memory, settings, subagents, skills, headless/SDK, output styles,
status line, checkpointing, plan mode, MCP) were **not re-crawled in this pass**: their expected
behaviour comes from the existing `docs/claude-code-compat.md` and earlier reading of the same public
docs. Treat those rows as "verified against the code, not against a fresh copy of the page".
The commands reference page (`/docs/en/commands`) and the long tail of the hooks and CLI pages
were only partly read (the fetcher truncates long pages), so the lists below can miss newer items.

Method for status: each repo claim was checked in the code (grep and reading) or by a test, not taken
from the compat doc. BUILT = works and has evidence; PARTIAL = some of the documented behaviour;
MISSING = not there. Evidence labels: unit (vitest, no process), local live (real `thevel` process
against a scripted stand-in chat server on 127.0.0.1; no real provider, no keys, no internet).

## Matrix

Before = status at the start of this pass. After = status now.

| # | Feature | Source | Before | After | Evidence |
|---|---|---|---|---|---|
| 1 | /help /clear /compact /model /agents /mcp /init /resume /plan /loop | slash-commands | BUILT | BUILT | commands/builtins.ts, phase5.test.ts |
| 2 | /permissions in the terminal session | slash-commands | PARTIAL (answered "unavailable" in the REPL) | BUILT | repl.ts; parity.test.ts "interactive session" |
| 3 | /todos | slash-commands | PARTIAL (same) | BUILT | same |
| 4 | /revert and /rewind (checkpoints) | slash-commands | PARTIAL (/revert unwired in REPL, no /rewind) | BUILT | repl.ts, builtins.ts; unit routing test |
| 5 | /status | slash-commands | MISSING | BUILT | session-info.ts; local live REPL |
| 6 | /context | slash-commands | MISSING | BUILT | formatContext unit test |
| 7 | /config | slash-commands | MISSING | BUILT | settings/layers.ts describeSettings; local live REPL |
| 8 | /hooks | slash-commands | MISSING | BUILT | formatHooks; local live REPL |
| 9 | /export | slash-commands | MISSING | BUILT | exportTranscript; local live REPL writes out.md |
| 10 | /review and /security-review (bundled prompts) | slash-commands | MISSING | BUILT | router.ts; unit test incl. user override |
| 11 | /skills | slash-commands | MISSING | BUILT | builtins.ts (REPL wired) |
| 12 | /usage (alias of /cost) with dollar estimate | slash-commands | PARTIAL (tokens only) | BUILT | formatUsage unit test |
| 13 | /add-dir | slash-commands | MISSING | BUILT | repl.ts rebuilds the permission engine with extra roots |
| 14 | /output-style | (output styles docs) | MISSING | BUILT | repl.ts writes user settings |
| 15 | /tasks (background shells) | slash-commands | MISSING | BUILT | repl.ts |
| 16 | /memory (edit memory) | slash-commands | PARTIAL (shows path) | PARTIAL | `#` quick memory covers appending; no editor launch |
| 17 | /doctor | slash-commands | PARTIAL (REPL says unavailable) | PARTIAL | REPL points to `thevel doctor` (CLI itself is BUILT) |
| 18 | /vim | slash-commands | MISSING | MISSING | answers that it is not built |
| 19 | /cd /login /plugin /reload-skills /reload-plugins /skill-doctor | slash-commands | MISSING | MISSING | not built (plugin management is `thevel plugin ...`) |
| 20 | Memory hierarchy: user, parent folders, project, `.local` | memory docs | PARTIAL (first file found only) | BUILT | memory-hierarchy.ts; unit test |
| 21 | `@import` anywhere in text, `~/` paths, not in code | memory docs | PARTIAL (whole-line only) | BUILT | memory-files.ts; unit test |
| 22 | `#` quick memory (project, local `#!`, user `#~`) | memory docs | MISSING | BUILT | addQuickMemory; local live REPL |
| 23 | CLAUDE.local.md / AGENTS.local.md | memory docs | MISSING | BUILT | unit test |
| 24 | Lazily loaded memory of subfolders | memory docs | MISSING | MISSING | not built |
| 25 | Settings layering user/project/local/managed with precedence | settings docs | PARTIAL (hooks, permissions, MCP read separately) | PARTIAL | settings/layers.ts is the single loader behind /config and /status; per-key consumers still read their own files |
| 26 | Managed settings file | settings docs | MISSING | PARTIAL | deny rules enforced in CLI and REPL; other managed keys are shown by /config but not enforced |
| 27 | Permission modes default/acceptEdits/plan/bypass/auto | permissions docs | BUILT | BUILT | permissions/modes.ts (other agent's area, verified by reading) |
| 28 | `dontAsk` mode | permissions docs | MISSING | MISSING | not built |
| 29 | Rule syntax Tool(pattern), allow/ask/deny | permissions docs | BUILT | BUILT | permissions/rules.ts header and tests |
| 30 | Additional directories | permissions docs | MISSING | PARTIAL | `--add-dir`, `/add-dir`; the `additionalDirectories` settings key is not read |
| 31 | Hook events (23 of the 33 documented) | hooks | PARTIAL | PARTIAL | missing: UserPromptExpansion, StopFailure, PostToolBatch, TaskCreated, CwdChanged, DirectoryAdded, FileChanged, PreModelSwitch, PostModelSwitch, MessageDisplay |
| 32 | Hook matchers, exit 0/2/other, JSON stdout, timeouts, command/http/prompt/agent | hooks | BUILT | BUILT | hooks/runner.ts, phase tests |
| 33 | Hook stdin: tool_use_id, permission_mode, transcript_path | hooks | MISSING | PARTIAL | fields sent when known; tool_use_id and permission_mode always, transcript_path only if a surface supplies it (none does yet); prompt_id, effort, agent_id absent |
| 34 | Hook output `systemMessage`, legacy `approve` | hooks | MISSING | BUILT | parseHookStdout; collected in `EventHookOutcome.systemMessages`; surfaces do not display them yet |
| 35 | PreToolUse `permissionDecision` allow/ask/defer | hooks | MISSING | PARTIAL | parsed; only deny is enforced. Honouring allow would let a hook skip prompts: left for the security pass |
| 36 | Subagent definition files, tools list, model | subagents docs | BUILT | BUILT | subagents/registry.ts |
| 37 | Subagent `disallowedTools` | subagents docs | MISSING | BUILT | registry + agent-loop filter; unit test (parse only, no live subagent run) |
| 38 | Subagent `permissionMode`, `skills`, worktree isolation fields | subagents docs | MISSING | MISSING | not built |
| 39 | Skills: SKILL.md, progressive disclosure, packs | skills docs | BUILT | BUILT | skills/skills.ts |
| 40 | Skill `disable-model-invocation` | skills docs | MISSING | BUILT | unit test |
| 41 | Skill `allowed-tools`, `context: fork` | skills docs | MISSING | MISSING | not built |
| 42 | Plugins and marketplaces | plugins docs | BUILT | BUILT | plugins/plugins.ts, extensions.test.ts |
| 43 | MCP stdio/http/SSE/WS, OAuth, prompts as slash commands | MCP docs | BUILT | BUILT | mcp/, phase5-mcp.test.ts (SSE/WS lightly tested) |
| 44 | MCP resources as @-mentions | MCP docs | MISSING | MISSING | not built |
| 45 | `--mcp-config` flag | cli-reference | MISSING | BUILT | local live: bad JSON fails clearly (success path not run) |
| 46 | Output styles | output styles docs | BUILT | BUILT | prompts/output-styles.ts |
| 47 | Status line command | status line docs | PARTIAL | PARTIAL | input has session, cwd, model, tokens only; no cost, version or workspace object |
| 48 | Checkpoints and rewind | checkpointing docs | BUILT | BUILT | sessions/checkpoints.ts |
| 49 | Background shells and tasks | background docs | BUILT | BUILT | tools/background-shells.ts, background.ts |
| 50 | Plan mode | plan-mode docs | BUILT | BUILT | exit-plan.ts, modes |
| 51 | Worktrees | worktree docs | BUILT | BUILT | cli-runtime.ts |
| 52 | `-p` with the prompt after other flags, bare-word prompt | cli-reference | PARTIAL | BUILT | local live |
| 53 | Piped stdin into `-p` (piped text before the prompt, or as the prompt) | cli-reference | MISSING | BUILT | local live (never hangs on an idle pipe: 250 ms idle limit) |
| 54 | `--output-format json` documented result fields | headless docs | PARTIAL (own shape) | BUILT | type, subtype, is_error, result, session_id, num_turns, duration_ms, total_cost_usd, usage; old fields kept; local live |
| 55 | `--output-format stream-json` | headless docs | PARTIAL | PARTIAL | now starts with a `system/init` record and ends with the `result` record; the records between are the harness's own runtime events, not Claude's message-shaped ones |
| 56 | `--input-format stream-json` (user messages) | headless docs | MISSING | PARTIAL | user messages joined into one prompt; no multi-turn streaming input; local live |
| 57 | `--resume`, `--continue`, `--session-id`, `--fork-session` | cli-reference | PARTIAL (no id, no fork) | BUILT | local live (session id and resume history) ; fork is code-only, not run |
| 58 | `--allowedTools`, `--disallowedTools`, `--append-system-prompt`, `--max-turns`, `--system-prompt` | cli-reference | BUILT | BUILT | cli.ts |
| 59 | `--add-dir`, `--settings`, `--max-budget-usd`, `--dangerously-skip-permissions`, `--version` | cli-reference | MISSING | BUILT | local live for version, bypass mode, budget flag validation; `--settings` permission rules and `--add-dir` run-through not asserted beyond exit 0 |
| 60 | `--verbose`, `--include-partial-messages` | cli-reference | MISSING | PARTIAL | accepted; no behaviour change (deltas already stream) |
| 61 | `--agents`, `--fallback-model`, `--permission-prompt-tool`, `--output-style`-style flags | cli-reference | MISSING | MISSING | not built |
| 62 | Programmatic API (SDK-like) | headless/SDK docs | PARTIAL | PARTIAL | `AgentLoop` and helpers are exported from the package; no packaged `query()` wrapper |
| 63 | Auto-compact, microcompact (result ageing), tool-result truncation | context docs | BUILT | BUILT | context/, token-efficiency.test.ts |
| 64 | Cost and usage tracking in dollars | cost docs | PARTIAL (tokens) | BUILT | priced from the model's listed price, `null` when unknown; no made-up numbers |
| 65 | IDE integration protocol | IDE docs | MISSING | MISSING | out of scope for the harness package |
| 66 | OS notifications | notification docs | MISSING | MISSING | Notification hook event exists; no OS toast |
| 67 | Vim mode, keyboard-shortcut file | interactive-mode docs | MISSING | MISSING | terminal uses line input; app has its own rebinding |
| 68 | Image/paste input in the terminal | interactive-mode docs | MISSING | MISSING | image blocks exist in the message schema; no CLI paste path |
| 69 | LSP / diagnostics tool | tools docs | BUILT | BUILT | lsp/, lsp.test.ts |
| 70 | TodoWrite, Task tools | tools docs | BUILT | BUILT | tools/todo.ts, task.ts |
| 71 | WebFetch, WebSearch (another agent's area) | tools docs | BUILT | BUILT | recorded only, not re-tested here |

Totals (71 rows; counts by column):

| | BUILT | PARTIAL | MISSING |
|---|---|---|---|
| Before | 18 | 17 | 36 |
| After | 46 | 13 | 12 |

## Settled after this pass (2026-12-16)

Rows above are kept as the 2026-11-25 snapshot. Changes since:

| Row | Now | Evidence |
|---|---|---|
| 28 `dontAsk` mode | BUILT | `permissions/modes.ts` (`dontAsk`: nothing is asked, anything that would ask is denied), `permissions/engine.ts` (`buildAsk` denies in `dontAsk` with the allow rule that would permit it), CLI `--permission-mode dontAsk`, session DTO; `harness/tests/dont-ask-and-dirs.test.ts` |
| 30 Additional directories | BUILT | `permissions/additional-dirs.ts` reads `additionalDirectories` from user settings, trusted project/local settings and the managed file; wired into `cli.ts` and `repl.ts` `extraRoots` next to `--add-dir` / `/add-dir`; `dont-ask-and-dirs.test.ts` |
| 35 PreToolUse `permissionDecision` allow/ask | BUILT | PreToolUse runs before the permission check; `allow` and `ask` are enforced, `deny` as before; desktop control stays the user's call. Same for 31's hook events as listed in `hooks/events.ts` |
| — Auto-todos | BUILT | a multi-step request plans todos automatically, only for a model that has TodoWrite; survives a model switch |
| — Per-project context | BUILT | objective, decisions, todo state, notes and files touched carried between sessions, built from real tool calls and todos |
| — Router ambiguity guard | BUILT | an "unclear" label from the routing brain only asks the user when the request text itself reads as vague or contradictory (`router/ambiguity.ts`, all three brain paths); `server/tests/ambiguity-guard.test.ts` |

Still open as listed in row 31 (10 hook events), 38, 41, 44, 56, 61 and the managed-settings /
stream-json / vim / paste / notifications / IDE items.

## What was implemented (with evidence)

All new code is in the existing architecture; new files: `src/headless.ts`, `src/settings/layers.ts`,
`src/context/memory-hierarchy.ts`, `src/commands/session-info.ts`. Edited: `cli.ts`, `repl.ts`,
`commands/builtins.ts`, `commands/router.ts`, `context/memory-files.ts`, `prompts/assembly.ts`,
`hooks/events.ts`, `hooks/runner.ts`, `skills/skills.ts`, `subagents/{builtins,registry}.ts`,
`loop/agent-loop.ts` (one filter line), and one appended export block in `index.ts`.

Tests: `packages/harness/tests/parity.test.ts`, 29 tests.
- unit: helpers, settings layers, memory hierarchy, quick memory, formatters, router, hook parsing,
  skills, agent definitions, and a real hook child process reading stdin.
- local live: eight `thevel` processes (`--version`, JSON result, piped stdin, stdin-only prompt,
  stream-json in and out, session id plus resume, flag errors, `--settings`) and one interactive
  session fed by stdin (`# note`, `/status`, `/hooks`, `/config`, `/todos`, `/permissions`, `/export`).
  The stand-in provider is a scripted OpenAI-format server on 127.0.0.1 (the same technique as
  `cli-gate.test.ts`), not MockProvider, because the CLI resolves providers by name from settings.
  No real provider, key or internet was used.

Suite run at the end: `cd packages/harness && npx vitest run`: see the counts in the final report below
the matrix totals. Typecheck clean (`npx tsc -p tsconfig.json --noEmit`); `dist` rebuilt.

Behaviour changes worth knowing:
- Memory is now hierarchical. User memory and parent folders' `AGENTS.md`/`CLAUDE.md` are included
  with the project's, where before only the first file found was. `~/.claude/CLAUDE.md` is therefore always
  loaded, not just as a fallback.
- `thevel "task"` (a bare word, no `-p`) runs the task once like `run`; it does not open an interactive
  session with an initial prompt as Claude Code does.
- The JSON result keeps all old fields (`status`, `finalText`, `toolCalls`, camelCase `usage`).

## What remains and why

- Hook events 10 of 33, `permissionDecision` allow/ask/defer, and extra stdin fields: allow/ask change
  who may approve a tool, so they belong with the security pass and the permission engine (not my area).
- `dontAsk` mode, `additionalDirectories` setting: the permission engine is another agent's area.
- Settings keys beyond permissions/hooks/MCP are shown by `/config` but each consumer still reads its
  own file; managed settings enforce deny rules only.
- stream-json multi-turn input and Claude-shaped message records, `--agents`, `--fallback-model`,
  `--permission-prompt-tool`: need a protocol design, not just a flag.
- Subagent `permissionMode`/`skills`/isolation, skill `allowed-tools`/`context: fork`: change what a
  child may do; need the permission model first.
- MCP resources as @-mentions, subfolder lazy memory, vim mode, paste/image input, OS notifications,
  IDE protocol: product surface work, not harness core.
- Not verified here: fork-session and `--add-dir` end to end through a tool call, any real provider,
  Windows PowerShell 7, Linux.

## Licences checked

None needed: no open-source harness was consulted for code or docs in this pass, and no code was copied.
