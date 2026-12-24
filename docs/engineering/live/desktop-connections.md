# Desktop connections: consent default, ease ranking, `electron-cdp`

Written 2026-11-25. Evidence classes: **unit** (no external process), **mock**, **local live** (a real local process Harness-Studio started, never an AI app), **real external app**, **real internet**. Status words: PASS / FAIL / NOT TESTED / BLOCKED.

## 1. Owner decision A: desktop control is allowed by default

- `router/settings.ts`: `desktopConsent` defaults to **true** (`saved.desktopConsent !== false`); a saved `false` is never overridden. `desktopAllowed(id)` = master switch on AND the app not switched off individually. Master off means nothing is driven, whatever stale per-app values say.
- One persisted switch, "Allow desktop control" (Routing → Autopilot, `PUT /api/autopilot/consent`). On = nobody is asked. Off = stays off and nothing nags (the `desktop-consent` waiting item is gone).
- `NEEDS_CONSENT` / state `ungranted` now only mean "the user switched it off". A desktop-capable app is `CONNECTABLE` until proved.
- Unchanged safety: never a terminal, a browser or the app that runs the harness (`assertDrivable`), never type into a non-target window, app output is untrusted data, one run at a time.
- Tests updated with the comment `owner-approved spec change`: `desktop-agent.test.ts` (3), `desktop-inspect.test.ts` (1), `autopilot.test.ts` (5 assertions). Class: unit. PASS.

## 2. Owner decision B: ease ranking when a product has CLI and desktop

`router/connection-ease.ts` (pure) documents and implements the ranking:

| rank | way | meaning |
|---|---|---|
| 5 | official-api, acp | vendor/local HTTP, or Agent Client Protocol (tie broken by list order, API first) |
| 4 | cli-headless | one-shot CLI with structured output |
| 3 | cli-pty | CLI in a pseudo-terminal, text from the screen |
| 2 | electron-cdp | Electron/Chromium app over DevTools Protocol |
| 1 | uia | Windows UI Automation |

`chooseWay` takes the highest-ranked **connected** way; if none is proved, the highest-ranked **present, untested** way (reported as "available, not yet proved"); a failed way is skipped and the choice falls down the list; every choice carries a reason and the list of what was considered.

Where it is used:
- `router/controls.ts` `ControlHub.productConnection(cliId)` and `easiestControl(cliId)` (additive); desktop members come from `desktopWaysFor` (registry `cli` link + desktop manager state).
- `inventory/candidates.ts`: a desktop app that is the same product as a CLI agent is folded into **one row**; the row carries `way`, `wayReason`, `waysConsidered`. CLI usable: CLI row kept, desktop row dropped. CLI not usable: desktop row kept with its way (`electron-cdp` or `uia`).
- `autopilot/run.ts` desktop step: a desktop app whose product already has a CONNECTED CLI is not touched at all (reported as "reached by an easier way already").
- Interface need reported (files I may not edit): `router/models.ts` / `router.ts` still rank by app id; if they should show `way`/`wayReason` on the ranking view they need to read the candidate fields above. Class: unit (`tests/connection-ease.test.ts`, 5 tests). PASS.

## 3. Owner decision C: the `electron-cdp` transport

### Research (accessed 2026-11-25)
- Electron's own tutorial shows `--remote-debugging-port=9222` to expose a DevTools endpoint on the app ([Electron docs](https://www.electronjs.org/docs/latest/tutorial/tutorial-first-app)); [VS Code debug recipes](https://vscode-debug-specs.github.io/javascript_electron/) and a [community gist on debugging Electron](https://gist.github.com/0xdevalias/428e56a146e3c09ec129ee58584583ba) use the same flag.
- Since Chrome 111 the DevTools WebSocket rejects any `Origin` not listed by `--remote-allow-origins` (HTTP 403) ([Chromium issue 40096993](https://issues.chromium.org/issues/40096993), [SublimeWebInspector #126](https://github.com/sokolovstas/SublimeWebInspector/issues/126)). A wildcard `*` is a known risk ([tidal-hifi #1017](https://github.com/Mastermindzh/tidal-hifi/issues/1017)), so the launcher passes only `http://127.0.0.1:<port>`, and the client sends no `Origin` header.
- Single-instance lock: apps that call `app.requestSingleInstanceLock()` hand a second launch over to the running copy and exit, so a second instance with the flag never opens a port ([remoteit/desktop #1379](https://github.com/remoteit/desktop/pull/1379), [rox-one #80](https://github.com/rox-one/rox-one/pull/80)). Harness-Studio does **not** work around it by killing anything: it reports `NOT_DEBUGGABLE` and what the user can do (quit the app and Connect again, or fall down to UI Automation).
- Packaged (Store/MSIX) apps cannot take arbitrary argv via a plain path; they start through `shell:AppsFolder\<AUMID>` and some ignore flags. This launch path is NOT IMPLEMENTED (see section 6): only a program path found by the scan is started.

### Design (no new protocol system; implements the existing `DesktopDriver` / `AppControl`)
- `desktop/cdp-launch.ts`: read-only discovery of `--remote-debugging-port=N` from process command lines (main process only); `launchDebuggable` starts ANOTHER instance with `--remote-debugging-port` and the narrow `--remote-allow-origins`, waits for `/json/version`, never kills or signals a running copy.
- `desktop/cdp-driver.ts`: `CdpDriver implements DesktopDriver` over a minimal WebSocket CDP session: finds the app's page targets, builds the same generic snapshot (roles from the accessibility tree/DOM: Edit, Button, text; password fields and their values excluded), types via `Input.insertText` / key events (no OS focus change), invokes buttons by real clicks with the same never-click list (Regenerate, Delete, ...), reads values, clears, waits for streaming by the same quiet-time logic in `calibrate.ts`/`desktop-control.ts`.
- `desktop/hybrid-driver.ts`: the default driver. `listWindows` asks DevTools first (rank 2) and falls back to UI Automation (rank 1); every later call is routed by window handle / snapshot number range, so `DesktopManager`, calibration, profiles, new chat, model listing and selection work unchanged over either.
- No per-app selectors anywhere: the input box, send method, new chat and model picker are learned by the existing calibration and stored in the profile store (profile gets `way`).
- `DesktopManager.connect`: after the usual refusals, if nothing worked through the window as it is (not running / not inspectable) and the app is allowed, one launcher attempt with a debuggable instance. The view exposes `way` + reason.

## 4. Test evidence

| Check | Class | Result |
|---|---|---|
| `tests/desktop-cdp.test.ts` with `HARNESS_DESKTOP_REAL=1`: a local fixture chat page (`tests/fixtures/desktop/fixture-chat.ts`, served by the test) in its own Edge app window started with `--remote-debugging-port` and a throwaway profile. Port discovery from command line; generic snapshot without password; calibration PONG round trip with exactly one message sent; profile `way: electron-cdp`; `<tool_call>` in reply taken as data; Regenerate refused; value-setter second way, non-empty box never overwritten, clear, stale snapshot refused; new chat; model list without choosing, select verified, locked model refused; no-port program gives no CDP windows; second launch of a running program reported honestly and running copy not killed | local live | 10/10 PASS (56 s) |
| Key chord parsing, ease ranking, candidate de-duplication, consent default and per-app off, autopilot desktop step, routes | unit | PASS (`connection-ease`, `desktop-agent`, `desktop-inspect`, `autopilot`, `desktop-scan`, `controls`, `inventory*`) |
| `scripts/live/desktop-uia-local.ts`, Calculator: UIA snapshot, buttons seven, plus, eight, equals invoked by id, display read back as "Display is 15" | local live | PASS |
| Same script, Notepad: window found, way reported `uia`, snapshot and value read worked. Notepad (Windows 11) reopened a previously saved document in the new window, so the harness correctly **refused to overwrite the non-empty box** ("the message box already holds text; it is not overwritten"). The marker text was therefore not typed | local live | PARTIAL: safeguard PASS, typing into an empty Notepad NOT TESTED |
| Hybrid way selection is `electron-cdp` for the Edge fixture and `uia` for Notepad/Calculator | local live | PASS |

Incident to report honestly: in the first run of the Notepad/Calculator script the cleanup closed the processes of the windows it had found, and Windows 11 Notepad had reused its session, so a Notepad window that held restored text was closed (Notepad normally restores its tabs on next start; no file was written or modified by Harness-Studio). The script now records every pre-existing process and never closes one. Not re-run against Notepad for that reason.

`tsc --noEmit` (server): my files clean; the only error is `src/connectors/text.ts(4,134)` from the parallel connector-layer agent.

## 5. Rules kept
No prompt was sent to any AI chatbot app. Only Edge started by the test (killed by its own pid) and the Calculator started by the script were touched. Nothing under `D:\recovery`. No git state changes.

## 6. NOT TESTED / NOT IMPLEMENTED (real AI apps)
- ChatGPT desktop, Claude Desktop, Codex desktop, Antigravity, Cursor, VS Code: attach, launch-with-flag, single-instance behavior, chat input discovery, streaming wait, model picker: **NOT TESTED** (login/quota gated; the owner tests these last).
- Which real apps keep the single-instance lock or ignore `--remote-debugging-port` (some Electron builds disable it via fuses): unknown until tested; the code reports `NOT_DEBUGGABLE` and falls to UI Automation.
- Packaged-app launch through `shell:AppsFolder` (AUMID): **not implemented**.
- Real-internet research claims above come from search-result summaries, not from reading each vendor's code.
- Security hardening of the DevTools port (any local process can reach a debuggable app's loopback port): deferred by the owner to the last phase.
