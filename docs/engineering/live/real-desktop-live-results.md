# Real desktop AI apps: live results

Runs: 2026-11-25 (first agent) and 2026-11-26 (finishing run). Evidence: `evidence/real-desktop/*.json`.
Script: `scripts/live/real-desktop-live.ts <app> [--no-send]` (one app per run, in-process, `planForApp` = probeDesktop + planDesktop, DevTools before UI Automation, human-like last).
Rule: at most one real message ("Reply with the single word ok") per installed app. The script now refuses a second send when the evidence shows one.
Classes: **live** = real installed app; **local-fixture** = a real window made by the test; **mock** = fake driver.

## Apps

| App | Message sent | Mode | readVia | Status | Root cause / note |
|---|---|---|---|---|---|
| ChatGPT desktop (live, 11-25) | yes, once | background | cdp (recorded as `uia`, see fix 3) | **connected**, answered "ok" in about 20 s | DevTools launch worked. A draft holding our own prompt, found in the box, was cleared before the run. |
| Codex.exe (live, 11-25) | no | none | none | unconnectable: no visible window | Not a separate installed app: the `OpenAI.Codex` package's only Start entry is ChatGPT.exe. The ChatGPT message covers this package, so it was not run again. |
| OpenCode desktop (live, 11-25) | yes, once | background | none | recorded **limit-reached**; verdict doubtful | Sent through DevTools. The window then showed "used today's free messages. They reset at Nov 20, 2026", a date five days before the run, listed *above* our prompt. Probably an old error in the open session's history, with the real turn still "Pending". Not re-sent, so unverified. Open item 1. |
| Gemini desktop (live, 11-26) | no | none | none | **needs-login** | Signed out ("Sign in", "Sign in to save activity"). A signed-out composer is drawn, but the rule is to skip. It ignores the DevTools flag. Without `--force-renderer-accessibility` UI Automation shows only the title bar (11-25 run); with it, 21 controls including the sign-in. |
| Freebuff desktop (live, 11-26) | no | none | none | **not sent: no message box** (needs the owner) | DevTools launch worked. The first launch showed "Freebuff couldn't load"; the next two loaded. The open view has no composer; "New chat" fails with "Folder does not exist" for a saved project. A composer would need a chat inside one of the owner's projects (a coding agent with file access) or the folder picker; neither was done. No sign-in screen was seen. |
| Free Claude Code (`fcc-desktop`) | no | none | none | not launched | Source read only: a tray icon that runs a local proxy server and opens an admin page in the browser. No chat window; browsers are never driven. |
| Antigravity, Antigravity IDE | no | none | none | excluded | Never driven in this run (the owner's Antigravity was open). The 11-25 agent did start an Antigravity instance of its own (`antigravity.json`): empty DevTools page, nothing typed, its process closed. |
| Claude desktop | no | none | none | excluded | Hosts this session. |
| VS Code | no | none | none | not tested | An editor with terminals, not a chat app. |
| Microsoft Copilot | no | none | none | not installed now | No Start entry or package (it was listed on 11-23/24). |
| DeepSeek Harness, WorkBuddyAI folders | no | none | none | not counted as installed | Only installer staging folders (`.new-{...}`) or a version file; no Start entry. |

## Notepad-class controls

| Control | Class | Result |
|---|---|---|
| Windows Notepad (11-25) | live | Notepad restored the owner's tabs; the insert was refused (NOT_EMPTY, nothing overwritten) but the window was then brought forward to try again (fixed, fix 1). The evidence shows no process was closed. Not used again. |
| Own WPF text box (11-26, `desktop-control-textbox.ts`) | local-fixture | UIA value insert and read-back worked. A filled box is refused with no foreground attempt. **A WPF value set takes the foreground**; the product now gives it back and reports `brief-foreground` (`emptyBoxRun.foregroundRestored: true`). Enter was blocked by the foreground guard once the owner's window was in front again. |

Side effect of the control runs: the owner was typing; because the test window took the foreground, a few of those keystrokes (a space and a "t") landed in it (`textKept: false` in the evidence). The window was closed by the script each time. The control should only be re-run when the machine is idle.

## Fixed in this run (tests: mock, in `desktop-live-fixes.test.ts`)

1. `human-like.ts`: NOT_EMPTY is final (failure `refused`); the window is no longer brought forward for a second try.
2. `human-like.ts`: if a "background" value set or invoke brings the target forward, the previous window is restored and the mode is `brief-foreground` (before: left in front on success and on no-reply).
3. `human-like.ts`, `reply-readers.ts`: replies read from a DevTools page are `readVia: "cdp"`, not `uia`; no OCR note for DevTools windows.
4. `calibrate.ts`, `inspect.ts`: DevTools windows no longer say "UI Automation shows no text".
5. `heuristics.ts`: single-line email, password, user name, phone, code or API key fields are never taken as the message box.
6. Script: current Store package and Gemini versions are looked up (the hard-coded path was stale); Antigravity, Claude and Windows Notepad removed as targets; no second send; probe runs do not overwrite a sent record; screenshots go to the temp folder (the capture itself was failing to compile).

## Checks (2026-11-26)

- vitest, 9 desktop and human-like files: 76 passed, 20 skipped (8 files passed, 1 skipped).
- `tsc --noEmit` (server, and the two scripts) and eslint on the touched paths: no output.
- Live runs on 11-26: foreground and clipboard unchanged after the Gemini and Freebuff runs; processes started were closed (including two Gemini helper processes that outlived the first kill).

## Open items

1. `converse` reads a limit message anywhere new in the window, including old history that renders late (the OpenCode case). Ignoring lines above our own prompt would fix that, but could then accept interface text as a reply or miss a top banner; it needs a live sample.
2. Gemini needs `--force-renderer-accessibility` on launch to be readable; the product launcher does not add it.
3. Windows PowerShell's managed UIA client shows classic Win32/WinForms edit boxes as unnamed, non-focusable panes, so the driver cannot see them.
4. A value set that takes the foreground (WPF) keeps it until the run ends; keystrokes typed meanwhile can reach that window.
5. Owner actions: sign in to Gemini; open a valid project in Freebuff; check the OpenCode allowance. Each still has its one message unused except OpenCode.

## 2026-11-27: on-demand opening, ChatGPT (live, owner approved and watching)

- Run 1: failed, nothing sent. The scan gives the Windows app execution alias (`WindowsApps\chatgpt-desktop.exe`): Node cannot check it as a file and the process is `ChatGPT.exe`. Fixed (`resolveAlias` in `router/desktop/index.ts`; the start failure reason is now reported).
- Run 2: passed. ChatGPT was closed; the product path (`DesktopManager.stream`, on demand) opened it, connected over DevTools (probe answered PONG) and answered the prompt "ok". Total about 162 s: snapshot 21 s, reply to the probe 76 s, Enter did not send and Ctrl+Enter did. All ChatGPT processes had ended after the script's clean-up.
- Not tested: through the harness server and web UI; a second prompt (expected faster: no probe, learned send key); other apps.
