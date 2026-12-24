# Security WP4: desktop control and DevTools launch (F11, F12)

Evidence label: **mock** (in-memory drivers, fake spawn/probe/process list/kill). No real app, window or prompt. Real-window tests were not run.
Paths are under `packages/server/`.

Owner decision kept: desktop control is allowed by default for registry apps, one saved off switch (`desktopConsent`), no new prompts.

## F11: reach and denylist

| Change | Where |
| --- | --- |
| The default "allowed" covers only registry apps with a `desktop` entry. Any other id needs its own saved per-app "on". Only registry apps were drivable before, so no user-visible change today. | `src/router/settings.ts` |
| Refused programs extended: editors/IDEs, password managers, mail, remote desktop, admin tools, more shells and browsers, `msedgewebview2`, every `claude*` spelling. | `src/router/desktop/desktop-agent.ts` |
| Refusals now run before the windows are listed (listing over DevTools already attached to the program and evaluated script in it). | same, `windowFor` |
| A window showing a visible password field is refused on every snapshot (inspect, Connect, routed prompt, human-like, controls). Programs in the test-only `unsafeAllowExes` are exempt, because the real-window fixture has a password field. | `desktop-agent.ts`, `driver.ts` (`passwordField`), `cdp-driver.ts`, `desktop-driver.ps1` |
| Off switch acts at once: queued jobs do not start, running jobs are aborted (checked every 100 ms, so it also works when another route flips the setting). | `desktop-agent.ts` |
| Autopilot looks at the switch before each app and again after the inspection. | `src/autopilot/run.ts` |

Not done on purpose: the plan's first-use confirmation (F11 c), which the owner decision rules out.

## F12: DevTools port and relaunched apps

| Change | Where |
| --- | --- |
| Started instances are recorded (memory and `<data dir>/cdp-launched.json`). `shutdownLaunchedDebuggables()` ends exactly those still running; a process `exit` handler calls it. An instance that exits by itself is dropped. | `src/router/desktop/cdp-launch.ts` |
| At start, left-over records are ended only if pid, program path, start time and port flag still match and the owning server is gone. An unreadable process list ends nothing. | `cdp-launch.ts`, `index.ts` |
| Port is drawn at random from 20000-59999 (redrawn if taken). Nothing is started if something already answers on the port. | `cdp-launch.ts` |
| `--remote-debugging-address` and wildcard `--remote-allow-origins` are refused in arguments and environment. | `cdp-launch.ts` |
| The planner's WebView2 variable had `--remote-allow-origins=*`; it is rewritten to the port's loopback origin before launch. | `index.ts` |
| A remembered port is forgotten when its program exits. | `cdp-driver.ts`, `index.ts` |

Plan item (c), attach only for registry apps the user allows, is met by the manager's gating plus the refusal-order fix.

Behaviour change: an app that Harness-Studio itself started with a port is now closed when the server exits. The user's own running copy is never touched.

## Tests (mock)

- New: `tests/desktop-hardening.test.ts` (F11), `tests/cdp-launch-lifetime.test.ts` (F12).
- `npx vitest run tests/desktop- tests/cdp-launch-lifetime tests/human-like tests/autopilot tests/approval-options tests/connector-integration tests/mcp-worker tests/quota-production tests/ranking tests/recovery-flow`: 18 files passed, 2 skipped; 208 tests passed, 21 skipped. `node-pty` printed `AttachConsole failed` traces during the run; no test failed.
- `tsc -p tsconfig.json --noEmit` (server) and ESLint on the changed TypeScript: no output (clean).
- Parse checks: the DevTools page script parses; `desktop-driver.ps1` has 0 parse errors; the new process start-time column returned a correct value for the checking PowerShell process itself (**local**).
- No existing test assertion was changed.

## Open items

- Not verified live: real-window tests (`HARNESS_DESKTOP_REAL=1`), password-field detection in a real UIA or DevTools window, `taskkill` of a real launched app.
- A chat app that shows a password-type field (for example an API key setting) is refused while it is visible.
- The exit handler does not run if the server is force-killed; the next start cleans up. Coordinator may also call `shutdownLaunchedDebuggables()` from `app.ts` `onClose` (not owned here).
- `src/connectors/planner.ts:149` still writes `--remote-allow-origins=*` into the plan (not owned); fix it at the source.
- `--remote-debugging-pipe` was not adopted (needs a different transport). A random port narrows but does not remove the unauthenticated-port risk against a local process while the app runs.
- On non-Windows, left-over instances opened through the environment are not ended at start (no start time to identify them).
