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
- (Superseded: DuckDuckGo and other engines were probed live; see docs/engineering/live/browser-search-and-fetch.md.)
- (Superseded, see Update 2026-11-25 below: tabs and `loading` now exist.)
- The picture is masked in-page; cross-origin frames are reported as not inspectable. Redaction is pattern-based and cannot catch arbitrary secrets with no recognizable shape or name.

## Update 2026-11-25: search engine chain, model web tools, tabs, loading
DuckDuckGo answers headless Chromium here with an HTTP 418 page. Decision: an ordered, health-aware engine chain in the omnibox, plus `WebSearch` / `WebFetch` / `WebCrawl` tools for the model over plain HTTP. Full results, design, SSRF/robots rules and test classes: `docs/engineering/live/browser-search-and-fetch.md`.
- Omnibox: `browser/search-engines.ts` + `BrowserController.searchOpen`; engine used and skipped engines are in `navigation` (notice shown in the panel); preference stored under `browserSearch` in the user settings (`GET|PUT /api/browser/search`, dropdown in the browser panel).
- Status response: `loading` (navigation in flight or `readyState` not complete) and `tabs`; routes `POST /api/browser/tabs`, `POST /api/browser/tabs/:id/activate`, `DELETE /api/browser/tabs/:id`. Tabs share one browsing profile (a context); pages a site opens join as tabs.
- Stale e2e `router.mjs` rewritten for Settings -> Routing tabs (old copy: `D:\recovery\stale\router.mjs.pre-routing-tabs`).
- Still open: UI-level live run of the new panel controls against a rebuilt server dist (server dist was not rebuilt; the web build passes); tabs are not covered by a Chromium-level live test (unit with fake pages only).
