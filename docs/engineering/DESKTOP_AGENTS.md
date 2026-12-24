# Desktop agents: chatbots and desktop apps as models

Harness-Studio reaches desktop chatbots and agent apps (ChatGPT Desktop, Gemini, Microsoft Copilot, Codex desktop, Antigravity, Freebuff,
OpenCode desktop, ...) through ONE generic mechanism, the `DESKTOP` transport, next to the CLI ways. There is no per-app code:
the same driver, the same calibration and the same safety rules work for any app whose window the operating system's accessibility
API can see. Per-app facts, when there are any, are DATA in `packages/server/src/app-registry.json` (`desktop: {...}`).

The MCP-worker way (Claude Desktop, Cursor, Windsurf, VS Code pull tasks over the bridge) stays; it is another rung of the same
ladder. The old "assisted" note (copy a task in by hand) is still listed as the last rung.

## How it works

The harness owns every tool call and every file write. The desktop app only chats:

1. The router gives a granted, connected app a candidate `desktop-text` (`router/models.ts`), handled like the text-command CLI
   agents: Harness-Studio sends the same prompt (`textModePrompt`, plus a line asking for commands inside a fenced code block so the chat
   shows them verbatim), reads the reply, and parses only `<tool_call>` blocks with the existing parser (`cli-text.ts parseReply`).
   The calls then go through the harness permission engine like any other agent's.
2. The driver (`router/desktop/`) is Windows UI Automation in one persistent PowerShell 5.1 process (`desktop-driver.ps1`,
   line-delimited JSON on stdin/stdout, started on first use, killed when idle for 90 s and on stop). No npm dependency and no
   native module.
3. A run: list the program's windows, bring the window to the front, snapshot the UIA tree (bounded: 1500 nodes, depth 50, 80,000
   characters; passwords never included), find the message box, insert the prompt (ValuePattern.SetValue, read back and verified;
   else clipboard paste with Ctrl+V and the clipboard saved and restored), send (Enter, else Ctrl+Enter, else the nearest enabled send
   button, invoked, never by mouse), then poll snapshots until the new text has been unchanged for the quiet period and no Stop
   button is showing. The reply is the text that appeared after the prompt's echo, minus the prompt, minus button/link/tab labels
   (`heuristics.ts extractReply`).
4. Regeneration: the same task is sent again in the same chat, or in a fresh one when the app's new-chat shortcut is known (learned
   from the UI, or given as `desktop.newChatShortcut` in the registry; never guessed). The router's own fallback and handoff logic
   runs further attempts. A "Regenerate" button is never clicked: the driver refuses buttons named regenerate, retry, redo, delete,
   upgrade, subscribe, sign out and the like.

## Safety rules

- Opt-in per app (router setting `desktopAllowed`, off by default) with the plain line "Brings the app's window to the front and
  types into it." A one-time global consent (`desktopConsent`, off by default) counts every registry desktop app as allowed unless the
  user switched that app off explicitly (the per-app choice wins). Nothing is driven without one of them.
- Never at start-up and never from `Connections.connectAll`: the manager has no timers and starts nothing; the PowerShell process
  starts on a Connect or on a routed prompt whose chosen candidate is that app (`tests/desktop-agent.test.ts` asserts it). The
  autopilot may call `desktopService.connect(appId)` after consent; it refuses an app that is not allowed.
- Focus guard: immediately before every keystroke and paste, the PowerShell process checks that the foreground window is the target
  window (or belongs to its process). If not, the run aborts with a clear error and sends nothing more.
- Host exclusion: refused are any process in the server's own ancestor chain, Claude Desktop (`claude`, which hosts Claude Code),
  terminals, browsers and the shell, and anything not in the registry. (Tests that use a browser window as a fixture pass an explicit
  `unsafeAllowExes`; the app never does.)
- Password fields (`IsPassword`) are never read, written or listed. A message box that already holds text is never overwritten.
- Everything read from a chatbot is untrusted data. Only `<tool_call>` blocks in Harness-Studio's protocol are parsed; blocks that are the
  prompt's own example echoed back are removed first. The driver never clicks anything found in a reply and never follows links.
- One run at a time over the whole screen (there is a single foreground window), a stop control that aborts and releases, hard
  timeouts, and the clipboard restored.
- An app whose content UIA cannot see is reported `not inspectable` with the reason. Harness-Studio never falls back to blind typing.
- Other platforms: the driver interface is `DesktopDriver` (`driver.ts`). Elsewhere `supported()` says "unsupported on this
  platform" and nothing runs.

## Grant and connect an app

Settings → Routing → Apps → "Chatbots and desktop apps": switch the app on (Allow), start the app and sign in, press Connect. Connect
sends one harmless probe, `Reply with exactly one word: PONG`; only if it round-trips is a profile stored. The card then says
`ready (desktop)` and the app is a candidate in `/api/router/ranking` and `/api/inventory/candidates`. Routes:
`GET /api/router/desktop`, `PUT /api/router/desktop/:id {allowed}`, `PUT /api/router/desktop-consent {consent}`,
`POST /api/router/desktop/:id/connect`, `POST /api/router/desktop/:id/stop`, `POST /api/router/desktop/:id/models` (reads the model picker),
`DELETE /api/router/desktop/:id/profile`.

A program no registry entry knows is listed when the brain judges it a chat app (`app-judgments.json`), or when the user
points at it with **Add app by path** (`POST /api/router/scan/add`, kept in `added-app-paths.json`). A path the user added is
offered whatever its name says — a folder is looked into for its one program — and it stays switched off until the user
allows it, like every other app. This is how an app that is not on any list at all (a small chat client, a new agent) can
still be routed to without Harness-Studio guessing.

The router asks for one look before it ranks desktop apps (1.5 s at most, never in tests): what is running is read from the
process list, not from windows, so an app that is already open is preferred over one the prompt would have to start and wait
for. An app whose last run failed is left alone for 15 minutes (`ON_DEMAND_RETRY_MS`) instead of being opened again by the
next prompt; a user's Stop is not counted as a failure. A prompt that picks an app with no profile opens and connects it
inside a 25 s budget (`CONNECT_FOR_PROMPT_MS`), so one slow window cannot hold the whole turn.

The send control is found by name ("Send", "Send message"), and failing that only as an icon at the right end of the message
box or right under it (`heuristics.ts`): a wide labelled toolbar button ("Plugins", "Search", a model picker) is never pressed.
When the button a profile remembers has gone (an app update), the first current candidate is used instead of failing.

## Profiles

`desktop-profiles.json` in the data dir keeps, per app: program name, app version, how the input was found (control type,
automation id, name, class), how the text goes in (value or paste), how it is sent (Enter, Ctrl+Enter or a named button), the
quiet period that worked, calibration and verification dates, and hints for the model picker, effort control and new-chat control.
A later run reuses it and re-verifies it cheaply (finds the box again; falls back to the generic search; updates the profile if
the send way changed). To remove a profile: `DELETE /api/router/desktop/:id/profile`, or delete the app's entry (or the file);
the next Connect calibrates again.

## What UI Automation cannot see

Apps that draw their own interface (games, some canvas or GPU-rendered UIs, some Qt/Flutter apps) or that start their accessibility
tree only on request expose no text; Chromium and Electron apps build theirs the first time a client asks, so the first snapshot is
retried for a few seconds. Packaged (Store) apps run under a frame host, so their windows may not belong to the app's own process.
A window that is minimised, on another virtual desktop or covered by an elevated window may refuse the foreground. Anything not
exposed this way is reported `not inspectable`, never guessed.

## AppControl (model picker, new chat)

`router/desktop/desktop-control.ts` implements `AppControl` (`router/control.ts`) generically; `desktopControlFor(appId)` returns it.

- `newSession({title})` starts a new chat by the control found by name (/new chat|conversation|session|thread/) or the new-chat
  shortcut when the profile or registry has one, and verifies that earlier messages are gone (otherwise it aborts and sends nothing).
  The title goes as the first line (`Task: <title>`) of the first message, so `titledByApp` is false; renaming through the UI is not
  attempted.
- `listModels()` finds the picker (stored hint, a control named "model", or a combo box / dropdown near the input or the window top),
  opens it, reads every option (name verbatim, enabled state, selected state, lock/upgrade markers) WITHOUT clicking any option,
  closes it with Escape and verifies it closed. It returns null when there is no picker. Locked or disabled options are `usable:
  false` with the app's own words as `lockedReason`. The effort/thinking control is read into `effortLevels` of the selected model.
- `select({model, effort})` reopens the picker and clicks the option whose name equals the request exactly (never fuzzy, never
  locked), then reads the app back to verify; on failure it restores the previous selection when it can.
- `capabilities()` is files/terminal/web/images/structuredTools false and persistentChat true unless `desktop.capabilities` in the
  registry says otherwise (source `registry` vs `assumed`).

## Adding macOS (AX) and Linux (AT-SPI) drivers

Implement `DesktopDriver` (`driver.ts`): `supported`, `listWindows`, `ancestors`, `foregroundInfo`, `foreground`, `snapshot` (the same
`UiaNode` shape: type names as UIA's, with `Text`, `Edit`, `Button`, `MenuItem`...), `readValue`, `insert`, `clear`, `press`, `invoke`,
`expand`, `abort`, `close`. Keep the rules in the driver itself: the focus check immediately before each key or paste, no password
fields, no mouse, refuse regenerate/delete/upgrade-like names. Then pass it to `createDesktopManager({ driver })` on that platform.
Everything else (calibration, profiles, candidates, control) is shared.

## Checks

- `tests/desktop-agent.test.ts`: fake driver; grant → Connect → candidate → routed prompt → harness write → outcome; no driving at
  start-up; refusals; serialisation; stop; consent.
- `HARNESS_DESKTOP_REAL=1 npx vitest run tests/desktop-uia.test.ts`: the real driver against a fixture chatbot in an Edge app
  window (it moves the real focus, so it only runs when asked).
- `npx tsx scripts/desktop_check.ts --list` and `--app <id> [--launch] [--models]`: Connect and read-only model list on one real
  app; it never calls `select()` and refuses Claude Desktop, terminals and browsers.
- `packages/web/tests/e2e/desktop.mjs`: the panel.

## What a real app taught (ChatGPT Desktop, Windows, Electron)

Read from its UIA tree, and now handled generically (no app name in the code):

- Its message box (a contenteditable Edit) reports its placeholder as its value ("Work with ChatGPT"). A value equal to the control's own
  name is empty, not the user's draft.
- Screen-reader-only labels ("You said:", "ChatGPT said:") are Text nodes 2 px wide, and each message has a time stamp ("10:06 AM"):
  text that is not shown, and time stamps, are not conversation (`heuristics.ts contentLines`).
- Only the Document that holds the message box is read, so a browser frame's own notices (Edge's "signed in" bubble) never become
  part of a reply.
- Its model picker is a menu with entries "Select model" (switches the menu to the model list), "Reset to default" and "Power" (a
  slider). A menu entry named like "Select model" is treated as navigation and the model list behind it is read; actions are never
  touched; a slider is not moved (its levels cannot be listed without changing it). Lock hints are visually hidden text in the model's
  row ("Locked, opens access options", "Usage limit reached").
- Several windows of one program can exist (an avatar overlay next to the main window): the largest visible one is used.
