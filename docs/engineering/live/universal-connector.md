# Universal connector layer: research, design, test bed, integration plan

Date: 2026-11-25. Branch recovery/stabilise. New code only: `packages/server/src/connectors/**`, `packages/server/tests/connectors-testbed.test.ts`,
`packages/server/tests/fixtures/connectors/**`, `scripts/live/connectors-testbed.ts`. Section 4 records the later integration into existing files. `tsc --noEmit` clean; eslint clean on the new files.
Result classes used below: unit / mock / local live / real external app / real internet. Status words: PASS / FAIL / NOT TESTED / BLOCKED.

## 1. Research: control surfaces (sources read 2026-11-25 unless noted)

| Source | Fact used |
|---|---|
| https://code.claude.com/docs/en/headless | `-p/--print`; `--output-format text|json|stream-json` (stream-json is newline-delimited, needs `--verbose`); `--continue`/`--resume <id>`; `--allowedTools`, `--permission-mode`, `--permission-prompts none` (v2.1.259+): unattended runs deny instead of waiting; stdin is read and capped at 10 MB; exit code 0 vs non-zero; a failure inside the run (missing auth) is printed as the result on stdout with exit code possibly 0 -> classify the text, not only the exit code; `--bare` skips hooks/MCP/CLAUDE.md for faster, deterministic scripted runs. |
| https://learn.chatgpt.com/docs/non-interactive-mode (redirect of developers.openai.com/codex/noninteractive) | `exec "<task>"` prints only the final message on stdout, progress on stderr; `--json` = JSON Lines events (`thread.started`, `turn.completed`, `item.*`, `error`); default sandbox read-only, `--sandbox workspace-write`; `--full-auto` no longer supported (flag patterns rot: probe, do not hard-code); `exec -` reads the prompt from stdin; `resume --last`; `--ephemeral`; needs a git repo unless `--skip-git-repo-check`; CI key via env var only on the invocation. |
| https://agentclientprotocol.com/protocol/overview | JSON-RPC 2.0, agent is a subprocess; `initialize` (capabilities: loadSession, fs, terminal), optional authenticate, `session/new` or `session/load`, `session/prompt` (turn ends with a stop reason), one-way `session/update`, agent-initiated `session/request_permission`. The page does not itself name stdio; stdio is the de-facto transport used by every ACP CLI seen on this machine (live/real-apps.md). |
| https://modelcontextprotocol.io/specification/2025-06-18/basic/transports | stdio: newline-delimited JSON-RPC, no embedded newlines, server must not write non-MCP bytes to stdout (logs on stderr); Streamable HTTP: one endpoint, POST + optional SSE, `Mcp-Session-Id`, must validate Origin and bind to localhost. MCP server mode gives tools, it does not answer prompts. |
| https://aider.chat/docs/scripting.html | `--message/-m` (also `--msg`) sends one instruction and exits; `--yes` (env `AIDER_YES`) says yes to every confirmation; Python API is "not officially supported". The page does NOT document `OPENAI_API_BASE`; that route worked in our own run (live/real-apps.md L2, local live + real external app), so it stays a conventional, unverified-by-docs variable. |
| https://www.electronjs.org/docs/latest/tutorial/fuses | Fuses `nodeCliInspect`, `nodeOptions`, `runAsNode`, `onlyLoadAppFromAsar` are flipped at package time; `nodeCliInspect` off ignores `--inspect` and SIGUSR1. The page says nothing about `--remote-debugging-port` (a Chromium switch); treat it as "usually works, verify with /json/version". Read the fuse state of an app with `npx @electron/fuses read --app <path>` (not used by us yet). |
| https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2environmentoptions (updated 2025-01) | `AdditionalBrowserArguments`: switches go to the browser process, a repeated switch keeps only the last, the app's own value can override; `--edge-webview-switches` takes precedence. So the `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=N` route only works while the app does not set the property itself; the env-var name itself comes from Microsoft's WebView2 debugging guidance and is the thing to verify per app (/json/version). |
| https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controlpatternsoverview (2025-07) | UIA control patterns: Value (set text), Invoke (buttons), Text/TextRange (read documents), Scroll, LegacyIAccessible (the MSAA bridge). |
| live/real-apps.md and AI_APPLICATION_DISCOVERY_REPORT.md (this repo, 2026-11-23/24) | 29 discovered entries; 5 headless CLIs, 10 ACP CLIs, 7 desktop apps NEEDS_CONSENT, several UNCONNECTABLE; ACP plan-mode defect D-1; OpenCode serve free-quota exhaustion. |

Taxonomy conclusions (all encoded in `taxonomy.ts` + `cookbook.json`, per MECHANISM not per app):

CLIs, easiest first: ACP stdio (ease 10) > local HTTP server, OpenAI-compatible/Ollama/health (12) > headless structured (`--output-format stream-json|json`, `--json`, `--format json`, ndjson) (20) > headless text (`-p`, `--print`, `--message`, `exec`, `run`) (25) > MCP (30; server mode = tools only, client mode = it pulls our tasks) > PTY REPL/TUI (40).
Cross-cutting: approvals must be made non-interactive per CLI help (`--yes`, `--auto-approve`, `--approval-mode`, ...), ranked low/medium/high risk, `high` (`--dangerously-skip-permissions`, yolo) only with explicit consent inside a throwaway sandbox; session flags (`--resume`, `--continue`), cwd flags, ephemeral flags are parsed and kept on each invocation; stdin is closed on one-shot runs (a CLI that reads stdin to EOF otherwise hangs; tested: `stdin-reader`).
Pointing any CLI at OUR local OpenAI endpoint: documented flag (`--api-base`, `--base-url`, ...) > documented env var matching `*_BASE_URL|*_API_BASE|*_ENDPOINT` > config file given by a documented flag/env var or in a sandbox HOME > conventional `OPENAI_BASE_URL`/`OPENAI_API_BASE`/`ANTHROPIC_BASE_URL`/`OLLAMA_HOST` (low confidence, effect unverified). Dummy API keys are set for every `*_API_KEY` the help mentions.
Windows quirks handled: `.cmd/.bat` cannot be spawned directly (EINVAL since the 2024 Node CVE fix) -> `cmd.exe /d /s /c`, and prompts containing `& | % ^ " !` newline are sanitised for shims; `.ps1` -> `powershell -File`; PATH + PATHEXT resolution; 0-byte App Execution Aliases under `WindowsApps` are labelled (they may open the Store); npm/pip/AppX metadata read from the install folder; WSL-only CLIs are NOT covered (would need `wsl.exe -e`, NOT TESTED). **New finding (local live):** Windows ConPTY repaints the whole screen, so a prompt arrives as `>` followed by erase-line + newline for every remaining row and loses its trailing space; an end-anchored prompt regex fails until trailing blank rows are removed. Fixed in `renderTerminal` and the PTY sniff. Also: killing a node-pty process that just ended makes node-pty's helper print "AttachConsole failed" (noise only); the layer now asks the program to end first and only kills what is alive.

Desktop apps: Electron/Chromium (signature: `resources/app.asar`, `chrome_100_percent.pak`, `electron.exe`, window class `Chrome_WidgetWin_*`, `--remote-debugging-port` in the process command line; CDP at `/json/version`; Electron's UA carries `Electron/x`, which tells it from Chrome/Edge) > WebView2/Tauri (`WebView2Loader.dll`, `EBWebView`; env var route; overridable by the app) > browser/PWA over our own browser CDP > UIA (Qt, WPF, WinForms, WinUI/UWP; Value/Invoke/Text, MSAA fallback; empty tree for custom-drawn or Chromium without accessibility) > Java Access Bridge (Swing/AWT; `jabswitch -enable`) > deep link (one-way) > clipboard + SendInput (blind) > OCR/vision. Games/OpenGL/Unity/Unreal with an empty UIA tree and no CDP are reported UNCONNECTABLE with that reason. Each mechanism lists reliability, speed, needs and failure modes in `taxonomy.ts`.

## 2. Design (`packages/server/src/connectors`)

- `types.ts`: `ConnectorDeps` (exec, session, pty, fs, http, env, platform, now, sleep): everything injected. `deps.ts`: real implementations (process-tree kill, `.cmd` launch, node-pty).
- `taxonomy.ts`: mechanisms with ease rank, existing badge/transport alignment, `implementedInProduct`, probes, reliability, needs, failure modes.
- `cookbook.json` + `cookbook.ts`: data only; flag/subcommand/regex patterns per mechanism with sources; desktop signatures; window classes.
- `probes/`: `basics` (--version, --help, `<sub> --help`, bare run only when help is empty; stdin closed, time-boxed), `help-parse`, `acp` (initialize only, process tree killed), `mcp` (initialize + tools/list), `http` (identify OpenAI-compat/Ollama/health), `pty` (sniff, harmless Ctrl-D/Ctrl-C exit), `package` (npm/pip/AppX metadata), `desktop` (install-folder signatures, window class, cmdline port, live CDP, injected UIA sniff).
- `capabilities.ts` (help facts -> invocations per mechanism), `evidence.ts` (probe orchestration; PTY sniff only when nothing else answers), `planner.ts` (pure: ordered `PlannedWay[]`, `tools`, status `ready|no-way|unconnectable|needs-login|needs-payment`, explanations; profile failures demote, remembered login/payment blocks are reported not retried), `runner.ts` (executes ACP/HTTP/headless/PTY, approval retry, classification `ok|needs-login|needs-payment|needs-approval|failed|timeout|not-applicable`, fallback down the plan), `profile.ts` (versioned `ConnectorProfile`, stale on CLI upgrade, probe-logic change, moved exe, age), `endpoint-injection.ts` (pure), `index.ts` (`discoverCli`, `connectCli`, exports).
- Honesty rules: login/payment texts are classified before generic failure (payment first), never "failed"; a chosen way needs the answer to contain the expected token when one is given; desktop mechanisms are reported `not-applicable` by the runner (the product's own drivers execute them).

## 3. Synthetic test bed (class: local live, 2026-11-25)

Run: `cd packages/server && npx vitest run tests/connectors-testbed.test.ts` (or `npx tsx scripts/live/connectors-testbed.ts`). 33 tests, 33 PASS, about 97 s. 19 fake CLIs are real `node` child processes of one fixture script (`tests/fixtures/connectors/fakes.mjs`, one behaviour per `--fake=<kind>`) plus a real `.cmd` shim. The layer never sees the kind; it sees help text and behaviour only.

### Coverage matrix (mechanism x result)

| Case | Planned first | Answered by | Outcome | Time | Status |
|---|---|---|---|---|---|
| ACP stdio | acp | acp | ok | 3.6 s | PASS |
| MCP stdio (tools only) | tools: mcp-worker, no answering way | - | not-applicable (honest) | 10.4 s (PTY sniff run too) | PASS |
| headless `-p` text | headless-text | headless-text | ok | 2.4 s | PASS |
| headless `--output-format stream-json` | headless-structured | headless-structured | ok | 1.3 s | PASS |
| `exec` subcommand `--json` | headless-structured | headless-structured | ok | 1.4 s | PASS |
| `--message` (Aider-like, banner) | headless-text | headless-text | ok | 1.9 s | PASS |
| PTY-only REPL, `>` prompt | pty | pty | ok | 5.6 s | PASS |
| REPL with ANSI colours + spinner + bracketed paste | pty | pty | ok | 6.7 s | PASS |
| local HTTP server (`serve --port`, OpenAI-compatible) | http-api | http-api | ok | 3.8 s | PASS |
| needs approval flag | headless-text | headless-text (retried with `--auto-approve`) | ok | 2.2 s | PASS |
| slow starter (1.5 s) | headless-text | headless-text | ok | 4.4 s | PASS |
| reads stdin until EOF | headless-text | headless-text | ok | 2.8 s | PASS |
| prints login required | headless-text | headless-text | needs-login (profile.blocked set) | 3.1 s | PASS |
| prints 402 / insufficient credits | headless-text | headless-text | needs-payment | 3.1 s | PASS |
| acp advertised, handshake fails, `-p` works | headless-text (acp demoted, `confirmed=false`) | headless-text | ok | 3.8 s | PASS |
| stream-json/json crash at run time | headless-structured | headless-text after 2 failed structured tries | ok (fallback) | 3.9 s | PASS |
| Windows `.cmd` shim | headless-text | headless-text (kind cmd-shim) | ok | 2.5 s | PASS |
| prints nothing | none | - | not-applicable | 5.3 s | PASS |
| `--help` hangs, leaves a grandchild | none | - | not-applicable; probe took 4.6 s incl. PTY sniff; separate test: time-boxed at 1.2 s, grandchild pids all gone | 4.6 s | PASS |
| not on PATH | none | - | not-applicable | 0.1 s | PASS |
| endpoint injection by documented env var | headless-text | plain run FAILED honestly; with injected env OK, stand-in endpoint hit | ok | - | PASS |
| endpoint injection by config file + `--config` | headless-text | ok through generated config, endpoint hit | ok | - | PASS |
| stale profile (CLI version changed) | - | re-probed ("app upgraded") | - | - | PASS |
| failures demote a way; remembered login block reported | - | - | - | - | PASS |

Desktop (mock = injected fs/driver; local live = real process):

| Case | Class | Result | Status |
|---|---|---|---|
| Electron signature (`resources/app.asar`) | mock fs | electron-cdp relaunch with `--remote-debugging-port=9333` first | PASS |
| WebView2Loader.dll | mock fs | webview2-cdp with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` | PASS |
| Qt / WPF files | mock fs | uia first; Java -> java-access-bridge listed | PASS |
| game engine + empty UIA tree | mock | status unconnectable, reason "no accessibility tree and no CDP" | PASS |
| unreadable folder, no signature | mock | unconnectable with reason | PASS |
| local chat-like page in headless Chrome, CDP on :4962, page on :4961 | local live (real Chrome) | `/json/version` found, target title "Fake Chat" seen, plan browser-cdp ready now; Chrome tree killed, ports free | PASS |
| Notepad | local live path + injected UIA driver (mock sniff, not a real UIA walk) | uia way, ready | PASS (real UIA walk of Notepad: NOT TESTED here; the product's `router/desktop/uia-driver.ts` is the real driver) |

Never-hang evidence: every probe is time-boxed by `timeoutMs` and kills the process tree (taskkill /T); after the full run no `fakes.mjs`/`cdp-profile` processes were left (checked with Win32_Process) and ports 4961/4962 were free. Residual noise: one "AttachConsole failed" line from node-pty's helper in the test log (harmless).
Known limits of the test bed: fake CLIs imitate documented behaviours, they do not prove that a given real CLI answers (that is the last-test list, section 6). `mcp-stdio` takes 10 s because the PTY sniff runs when nothing else answers; consider `pty:"never"` when an MCP handshake succeeded.

## 4. Integration plan: applied 2026-11-25 (steps 1-5 in order, plus the human-like last resort)

Status words: DONE / PARTIAL / OPEN. Result classes: unit / mock / local live (real child processes, real node-pty, real local ports, real fixture folders) / real external app / real internet.
After each step these were re-run and passed: `tests/connectors-testbed.test.ts`, `acp-brain`, `acp-registry`, `agents`, `connect*`, `brief`, `cli-connections`, `more-ways`, `desktop-*`, plus `tsc --noEmit`. Final gates are at the end of this section.
New code: `router/connector-bridge.ts`, `router/local-endpoint.ts`, `router/desktop/connector-bridge.ts`, `router/desktop/human-like.ts`; tests `tests/connector-integration.test.ts` (17) and `tests/human-like.test.ts` (9).

1. **Way finder (DONE).** `router/connect.ts`: `FINDER_VERSION` is 10; `waysFromHelp` keeps its signature. A CLI the table does not know (a user-added command, or a known one whose help shows no way) goes to `discoverCli` through the new `ConnectHooks.unknownCli` hook; planned ways become `WayOption`s with taxonomy badges (`badgeOfMechanism`). Only ways the live runners can execute are handed over: ACP (when the handshake was confirmed), plain-text headless and the PTY. Structured-output headless, local HTTP and MCP server mode stay in the plan and in the connection's note ("also seen by the probes, not driven by the router yet"). Headless ways carry the CLI's own read-only flags, or the id says "no read-only mode" so `wayMayAct` treats them as able to act; approval flags are NOT added on this path. `needs-login`/`needs-payment` plans become the existing states ("needs sign-in", "quota exhausted" with a payment note) plus the new `Connection.blocked`. New `Connection.explain` carries the plan explanation. Without the `unknownCli` hook (tests) behaviour is the old one; production wiring is in `context.ts`.
2. **PTY (DONE).** `pty-agent.ts`: readiness uses `renderTerminal` and `COOKBOOK.repl.promptRegexes` (`atPrompt`, `screenOf`): a ConPTY repaint (prompt, blank rows, lost trailing space) is recognised, and the ready wait ends early once a prompt has been still for 600 ms. Launch goes through `ptyLaunch` = `unwrapShim` (the existing npm-shim handling first), else `launchSpec` (.cmd via cmd.exe, .ps1 via PowerShell). `isCmdSafeArg` stays in the connector runner (the PTY pastes the prompt, it is never a command-line argument). The existing safety rules of `ptyAgentStream` (setup/sign-in screen refusal, fail-closed input check) are unchanged.
3. **ProfileStore for unknown CLIs (DONE for user-added commands and for known CLIs with no help way).** Profiles live in `<data>/connectors/<key>.json` (`profileStoreAt`); `staleReason` decides re-probing; the proof result is written back (`recordProof`); a remembered login/payment block is reported without trying again until a forced connect. New `Connections.addCommand(command)` and `POST /api/router/connections/command`; user-added commands survive a scan. The PTY sniff runs only for user-added commands (`pty: "auto"`), never for known CLIs (`pty: "never"`). `inventory/candidates.ts` got no "scan every PATH executable" source (out of scope, as planned).
4. **Desktop (PARTIAL).** DONE: `router/desktop/connector-bridge.ts` (`uiaSniffDriver`, `planForApp` = probeDesktop + planDesktop, `desktopWaysFromPlan`, `honestReason`); the debuggable launcher asks the plan how to relaunch (flag for Electron/Chromium, `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` for a pure WebView2 host, new `LaunchOptions.env/noFlag`) and declines to relaunch an app whose install folder shows a non-Chromium framework, saying why; `desktop-scan.ts` `explainUnconnectable` replaces the generic UNCONNECTABLE sentence with the folder-based finding (the status is NOT upgraded: an app without registry window data is still not driven). CDP before UIA at window listing already existed in `HybridDesktopDriver` and is unchanged. OPEN: the hybrid driver does not read the plan to choose its order per app; the `app-registry.json` seeds and the cookbook fallback are used side by side, not merged.
5. **Autopilot, report, endpoint injection (DONE with one open item).** The autopilot report has `paymentNeeded` and `connectionExplain`; `noteBlocked` puts login and payment into the waiting lists (`sign-in`, new `payment` kind, web badge added) and never into a failed step. `ModelRouter.noteCandidateWays` feeds the inventory candidates' `way`/`wayReason` into the ranking's `why`. `router/local-endpoint.ts`: `prepareInjection` writes generated files only inside the sandbox directory (a path outside is refused); `runWithLocalEndpoint` merges `env`/`args` into the run and claims "uses the local model" only when the endpoint's own request counter moved. OPEN: nothing calls it from the connection ladder yet, because no concrete local endpoint (URL and counter) is chosen anywhere in the server. `router/router.ts` was not changed (nothing there reads candidates).

### Human-like last resort (universal fallback: mechanism DONE, real AI apps NOT TESTED)
New mechanism `human-like` (ease 90) is the last entry of `planDesktop` after CDP, UIA, clipboard and OCR; it is not offered for a custom-rendered game window (those stay `unconnectable`). For a CLI the equivalent is the PTY way (a hidden terminal), already the CLI's last rung; no separate CLI entry was added. `router/desktop/human-like.ts` (`humanLikeAsk`), `DesktopManager.humanLike` and `stream(..., { humanLike: true })`: find the message box, put the prompt in (UIA value pattern, else clipboard paste with the clipboard saved and restored), send, wait for the reply to settle, return only text that was not in the window before the send and is not just the prompt echoed. It runs through the normal stream/error path, so fallback and quota logic apply.
- The mode is recorded and never overstated. "background": no key was pressed, the window never came forward, and the foreground window is the same before and after (UIA value + Invoke; `invoke` gained a `background` option that skips the foreground check, because the Invoke pattern acts on the control itself). "brief-foreground": the window had to come forward (Enter, Ctrl+Enter and paste need the foreground on Windows); the previous foreground window is restored best effort and `foregroundRestored` says whether it was. If an app stole the focus during a background run the result says brief-foreground.
- Failure causes: no-input-found, send-not-confirmed, no-reply (also "only the prompt echoed"), unreadable (empty accessibility tree), plus refused, stopped, foreground-failed, error. Nothing is typed after no-input-found, refused or unreadable.
- Guards unchanged: the single persisted desktop-consent switch (default allowed), no terminals, browsers or the app that hosts THE-VEL, one run at a time. Nothing here closes a window or kills a process (the earlier Notepad incident cannot recur through this path). Starting an app that is not running reuses the existing debuggable launcher only; there is no generic "start any app" step.
- Limits: reading the reply needs text in the accessibility tree; a Chromium/Electron window with accessibility off is `unreadable` (clipboard copy of the reply and OCR are NOT implemented). Background mode needs a writable value pattern and an invokable send control; most Chromium chat inputs only take paste, which needs the foreground, so brief-foreground is the common real case. The real UIA driver's new `background` invoke path was not run against a real window.

### Verified live vs mock
| Item | Class | Status |
|---|---|---|
| Unknown CLI found by the real probes (fake CLI processes), way finder, profile stored and reused, login block remembered and cleared by force | local live probes + mock Runner (the answer is a stand-in) | PASS; proves wiring, not that a real CLI answers |
| PTY prompt detection on ConPTY repaint text; launch spec | unit | PASS |
| PTY readiness through real node-pty with the fake REPL fixture | local live | PASS |
| Desktop plan from fixture install folders (Electron, WebView2, game); UIA sniff adapter | unit / local fixture folders; the UIA snapshot is a fake driver | PASS |
| Human-like flow, modes, failure causes, guards, manager stream | mock (in-memory fixture chat behind a fake DesktopDriver) | PASS; NOT proof for any real AI app |
| Endpoint injection with the counter claim | local live (stand-in OpenAI endpoint, fake CLI processes) | PASS |
| Autopilot waiting lists, router `why` | unit | PASS |
| Real UIA driver `background` invoke; real WebView2 relaunch via the variable; real Electron relaunch; human-like against any real desktop app; real CLIs through the new fallback | - | NOT TESTED (needs the owner's go-ahead and real apps) |

Risks (as planned): (a) cookbook flags rot, the plan is rebuilt from the CLI's own help and profiles go stale on a version change; (b) the PTY sniff starts the program: only for user-added commands; (c) approval flags are not applied on the router path; (d) probes are `--version/--help`, ACP/MCP `initialize`, PTY sniff with immediate exit; (e) ACP plan-mode defect D-1 untouched; (f) no probe sends a model prompt. Security hardening stays LAST.

## 5. What remains impossible or unverified (honest UNCONNECTABLE reasons)

- Custom-rendered games/engines, remote-desktop/VM windows, DRM/secure windows: no accessibility tree and no CDP; OCR cannot type reliably or read back.
- Electron/CEF apps that refuse relaunch with a debugging port (single-instance hand-over, policy), WebView2 apps that set `AdditionalBrowserArguments` themselves, UWP apps where the packaged launcher drops args: reported with `needs-relaunch` evidence, verified only by `/json/version` after relaunch.
- Java apps without the Access Bridge enabled; Flutter without semantics; Chromium UIs without `--force-renderer-accessibility`.
- Microsoft Store packaged CLIs behind App Execution Aliases that are not installed; WSL-only CLIs (not covered: NOT TESTED).
- CLIs that require a login: reported `needs-login`; the layer never signs in.

## 6. To test LAST with the user's accounts (NOT TESTED now)

Real Claude Code, Codex CLI, Gemini CLI, Qwen Code, Copilot CLI, Goose, Hermes, iflow, cline, auggie, Mistral Vibe, vibe, agy, OpenCode paid models through `connectCli`; AI chatbot desktop apps (ChatGPT, Codex desktop, Gemini desktop, Copilot, Claude Desktop) through `probeDesktop`+CDP/UIA; a real Electron app and a real WebView2/Tauri app with the relaunch env var; real UIA walk of Notepad/Calculator through the product driver; WSL CLIs; endpoint injection on real CLIs (Aider via `OPENAI_API_BASE` worked locally in live/real-apps.md L2, others untested).
