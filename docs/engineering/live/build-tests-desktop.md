# Desktop apps: build tests through the harness (2026-11-27)

Work in progress. Driver: `scripts/live/build-project.mjs`. Result files: `data/build-project/`.
Classes: LIVE (real installed app), LOCAL-FIXTURE (private headless Chromium page), MOCK (fake driver).

## Live runs

### chatgpt, website, attempt 1 (LIVE, 16:50-16:55)

Opened by THE-VEL and closed after. The Connect test message went in; the app showed "Reconnecting n/5 ... unexpected status 402 Payment R(equired)". Status of the app: **needs-payment** (no second attempt; `application` not run). Result `data/build-project/chatgpt-website.json`.

Harness gaps seen in this run, fixed afterwards (MOCK tests in `desktop-chat-activity.test.ts`, not re-proved live):
- 184 s with no activity line while connecting: stages and a 15 s heartbeat are now sent during Connect.
- The payment error was read as the app's "answer" after about 3 minutes: a 402 / insufficient-balance line now ends the wait at once; "Reconnecting n/5" counts as busy.

### opencode-desktop, website, attempt 1 (LIVE, 17:01-17:03)

Opened by THE-VEL and closed after. Failed in Connect: "the message box disappeared; nothing more was sent". Result `data/build-project/opencode-desktop-website.json`.

Follow-up without sending anything (LIVE, `desk-inspect.mjs`, a scratch script): the new-session screen has a "Prompt" box and a "Send" button; the sidebar is collapsed, so "New session" is off screen (the harness did not use it); the box still held the harness's own test message, so it never left (that draft was cleared). Probable cause: sending covered the composer (a dialog), and the harness then pressed keys on a stale control id and did not say what the app showed.

## What a chat app can do (owner, 2026-11-27)

Chat applications (ChatGPT chat, Gemini, other chatbots) cannot create files on this computer. File ability is a capability (`app-registry.json` `desktop.capabilities.files`, absent = no). A chat app passes a build test when **the harness writes working files from its reply** through the normal Write tool, permissions and verification. Coding / cowork apps may act themselves only under the direct-edit permission, judged by the real diff.

## Found by review before the first live prompt

| Bug | Effect | Fix | Test |
|---|---|---|---|
| Code in a highlighter or read-only editor was read element by element, or as a message box | file contents in `<tool_call>` blocks lost or broken | `cdp-driver.ts`: code boxes and read-only viewers are one text node | `desktop-reply-render.test.ts` (LOCAL-FIXTURE) |
| Snapshot limits cut the END of a long chat | in a reused chat the newest reply and the message box were not read | oldest text is dropped, controls and newest text kept | same |
| Connect probe and first prompt each started a chat | two chats per first use | probe carries the chat marker and stores it | `desktop-chat-activity.test.ts` (MOCK) |
| Chat memory held generic reply/prompt lines | a chat of the owner's with the same words counted as ours | only the marker counts; every message starts with it | same |
| Chat chosen before a just-started app drew its controls | test message or prompt could go into the open chat | wait for the window before choosing | same |
| Own chat gone and no new-chat control | typed into whatever was open | nothing is sent | same |
