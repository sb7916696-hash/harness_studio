# Remaining owner features (2026-11-27)

Status: in progress. Classes: unit (no real app), LOCAL-FIXTURE (real Chromium, real server, local pages / canned API answers), MOCK (scripted model). No prompt was sent to any real AI app.

## Done in code (tests pending)
1. Lazy loading: `routes/router.ts prepareAgents` returns `{usable, done}`; `start.ts`; `routes/warm-agents.ts` (new); router provider lists in `routes/providers.ts`.
2. App history folder: `routes/app-history.ts` (new).
3. Auto-connect switch: `router/settings.ts`, `context.ts` (`SwitchedConsent`, `automaticConnections`), `GET|PUT /api/router/auto-connect`.
4. Browser: `browser/controller.ts` tool (tabs, search report), `harness/src/tools/user-browser.ts` (new) + `bash.ts` guard.
