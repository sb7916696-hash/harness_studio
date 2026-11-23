# Browser integration report (Phase 10)

## What already existed (recovered, reused)
- `packages/server/src/browser/omnibox.ts` (URL / domain / search classification), `controller.ts` (`open()` with domain-not-found fallback to DuckDuckGo), `selection-script.ts`, `selection-payload.ts` (redaction, `PAGE_MASK_SOURCE`, `countRedactions`, `selectionToPrompt`), routes in `routes/panels.ts`, shared schemas in `packages/shared/src/extensions.ts`, `BrowserSelectionCard.tsx`, e2e `browser-context.mjs`.
- Search is a top-level navigation to `https://duckduckgo.com/?q=<encoded>`: no iframe, no scraping.

## What changed
- Omnibox: a malformed `http(s)://` address containing spaces (e.g. `https://not a url`) now becomes a DuckDuckGo search instead of an error. Other schemes (file, javascript, data, ftp, chrome, view-source) stay refused.
- `POST /api/browser/navigate` now uses `open()` and returns an optional `navigation` object (`kind`, `query`, `fellBack`, `notice`) so the panel can say "Could not find a website at X, so DuckDuckGo was searched instead" / "Searched DuckDuckGo for X". Schema added to `BrowserStatusResponseSchema` (shared rebuilt). `WorkPanel.tsx` shows it (`data-testid="browser-notice"`).
- Recovery gap fixed: `WorkPanel.tsx` still used an old inline selection card that bypassed the server redaction/preview; it now renders `BrowserSelectionCard` (preview of the exact redacted prompt, redaction count, optional element picture). Without this the e2e failed (no preview).
- Redaction hardened (`selection-payload.ts`): `client_secret=...` / prefixed credential names, `scheme://user:pass@host` userinfo, `data:` URIs in any attribute (not only `url()`), and the page URL/title are now redacted in `sanitizeSelection` itself (not only in the payload).

## Tests run (all passed)
- `cd packages/server && npx vitest run tests/omnibox.test.ts tests/selection-payload.test.ts tests/selection-adversarial.test.ts tests/browser-prompt-route.test.ts tests/browser-selection-flow.test.ts tests/browser-selection-elements.test.ts tests/browser-tools.test.ts tests/api-key-and-panels.test.ts`: 8 files, 92 tests passed. (`browser-context.test.ts`, real Chromium, passed earlier in this session before the final redaction tweak; one later concurrent run hit an afterAll 60s hook timeout under load and was not re-run in isolation after the final edits -- see NOT RUN.)
- `tests/browser-context.test.ts` (real Chromium): 25 passed after the final edits (its afterAll hook timeout was raised from 60s to 120s because Chromium shutdown was slow under load).
- New tests: `selection-adversarial.test.ts` (hostile markup, obfuscated secrets, prompt-injection framing), `browser-selection-flow.test.ts` (selection -> `/api/browser/selection/prompt` -> normal session message -> model request; instruction first, page text fenced as untrusted data, secrets absent), `browser-selection-elements.test.ts` (real Chromium: button and nav captured with HTML, computed + matched CSS, accessible name; cookie/localStorage/password/attribute/URL-token secrets absent), omnibox additions (URL, `github.com`, `GitHub`, `best Java documentation`, awkward queries, lookalikes, navigate route notice).
- `cd packages/web && npx tsc --noEmit`: clean. `npm run build -w @harness-studio/web`: OK. `npm run build -w @harness-studio/shared`: OK.
- e2e `node packages/web/tests/e2e/browser-context.mjs`: PASS, 298 assertions (selection through shadow DOM/iframes, preview == composer text, picture attach, planted secrets).

## NOT RUN / limitations
- Server `tsc --noEmit` currently fails in `src/router/models.ts` (another agent's in-progress edit; no errors in browser/omnibox/panels files).
- Server `dist` was not rebuilt (not permitted); e2e uses the existing dist server plus current web source.
- The full server suite was not run.
- No real-internet check of DuckDuckGo or github.com (tests use fake page objects/local pages).
- The browser is a single page: there are no multiple tabs (new tab/close tab) and no explicit `loading` state in the status response; back/forward/refresh/title exist. Not added (would be new architecture).
- The picture is masked in-page; cross-origin frames are reported as not inspectable. Redaction is pattern-based and cannot catch arbitrary secrets with no recognizable shape or name.
