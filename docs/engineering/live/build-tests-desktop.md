# Desktop apps: build tests through the harness (2026-11-27)

Work in progress. Driver: `scripts/live/build-project.mjs`. Result files: `data/build-project/`.
Classes: LIVE (real installed app), LOCAL-FIXTURE (private headless Chromium page), MOCK (fake driver).

## Live runs

### chatgpt, website, attempt 1 (LIVE, 16:50-16:55)

Opened by Harness-Studio and closed after. The Connect test message went in; the app showed "Reconnecting n/5 ... unexpected status 402 Payment R(equired)". Status of the app: **needs-payment** (no second attempt; `application` not run). Result `data/build-project/chatgpt-website.json`.

Harness gaps seen in this run, fixed afterwards (MOCK tests in `desktop-chat-activity.test.ts`, not re-proved live):
- 184 s with no activity line while connecting: stages and a 15 s heartbeat are now sent during Connect.
- The payment error was read as the app's "answer" after about 3 minutes: a 402 / insufficient-balance line now ends the wait at once; "Reconnecting n/5" counts as busy.

### opencode-desktop, website, attempt 1 (LIVE, 17:01-17:03)

Opened by Harness-Studio and closed after. Failed in Connect: "the message box disappeared; nothing more was sent". Result `data/build-project/opencode-desktop-website.json`.

Follow-up without sending anything (LIVE, `desk-inspect.mjs`, a scratch script): the new-session screen has a "Prompt" box and a "Send" button; the sidebar is collapsed, so "New session" is off screen (the harness did not use it); the box still held the harness's own test message, so it never left (that draft was cleared). Probable cause: sending covered the composer (a dialog), and the harness then pressed keys on a stale control id and did not say what the app showed.

### opencode-desktop, website, attempt 2 (LIVE, 19:07-19:11, build 24a1ae2)

Used "New session" in the collapsed side bar, typed the test message and sent it; then "the message box was covered after sending was tried; nothing more was sent". Afterwards (read-only look) the box was empty and no session of the harness's was listed. Two harness weaknesses found and fixed after this run (MOCK, 142 desktop tests pass): the harness gave up after 4 s on a still-loading DevTools view and after about 5 s on a view that changes after sending (now 20 s and 30 s), and its error showed nothing when the covering view has only buttons (now lists them). Also: "Choose model variant" was taken for the model picker (the picker is the button naming the model).

## What a chat app can do (owner, 2026-11-27)

Chat applications (ChatGPT chat, Gemini, other chatbots) cannot create files on this computer. File ability is a capability (`app-registry.json` `desktop.capabilities.files`, absent = no). A chat app passes a build test when **the harness writes working files from its reply** through the normal Write tool, permissions and verification. Coding / cowork apps may act themselves only under the direct-edit permission, judged by the real diff.

## Fixed after the first attempts (committed in 24a1ae2; MOCK and LOCAL-FIXTURE, 141 desktop tests passed before the commit)

| Bug | Fix | Test |
|---|---|---|
| A chat app was asked to send Write commands only; a rendered reply shows no code fences | `file-reply.ts`: "File: path" + code block becomes a normal Write (workspace paths only; nothing inside a file is run); code blocks are marked by the DevTools snapshot and given back fenced; apps that may not edit are told to answer this way | `desktop-file-reply.test.ts`, `desktop-reply-render.test.ts` |
| No file ability recorded per app | `app-registry.json` `desktop.capabilities.files`; `stream` option `mayAct` honoured only when true (the router does not pass it yet) | same |
| After a failed send, a key went to a stale control id; a covering dialog was reported as "message box disappeared" | no more keys; the dialog's text (or its limit line) is the error; Escape, then the own draft is removed | `desktop-chat-activity.test.ts` |
| An unsent test message left in the box blocked every later run | text that is only Harness-Studio's is removed first; anything else is left alone | same |
| "New session" in a collapsed side bar was ignored | off-screen new-chat controls are used (DOM click) | same |
| No new-chat control: the open chat was used even when it held a conversation | only an empty start screen is adopted (and marked); otherwise nothing is sent | same |
| Model picker: nothing offered to the router; models under "More models" missing or not selectable | list read after Connect and kept in the profile; `readyApps()` carries `models`; `stream` takes `model`/`effort`, selected and verified before sending; plain history links are never taken for the picker | `desktop-models.test.ts` |
| A cache folder named `copilot` counted as the Copilot app | a window app needs a program in its folder | `desktop-scan.test.ts` |

## Found by review before the first live prompt

| Bug | Effect | Fix | Test |
|---|---|---|---|
| Code in a highlighter or read-only editor was read element by element, or as a message box | file contents in `<tool_call>` blocks lost or broken | `cdp-driver.ts`: code boxes and read-only viewers are one text node | `desktop-reply-render.test.ts` (LOCAL-FIXTURE) |
| Snapshot limits cut the END of a long chat | in a reused chat the newest reply and the message box were not read | oldest text is dropped, controls and newest text kept | same |
| Connect probe and first prompt each started a chat | two chats per first use | probe carries the chat marker and stores it | `desktop-chat-activity.test.ts` (MOCK) |
| Chat memory held generic reply/prompt lines | a chat of the owner's with the same words counted as ours | only the marker counts; every message starts with it | same |
| Chat chosen before a just-started app drew its controls | test message or prompt could go into the open chat | wait for the window before choosing | same |
| Own chat gone and no new-chat control | typed into whatever was open | nothing is sent | same |
