# Existing browser audit and changes

## What existed (harness-studio)

`packages/server/src/browser/controller.ts`: one headless Chromium page (Playwright, fresh profile, so the user's sign-ins are never
seen), shared by the Browser panel and the agent's `Browser` tool. Actions: navigate, click, type, press, scroll, read_text, read_page,
find, fill, hover, wait, console, screenshot, back, forward, reload. Pages load over http(s) only; cloud-metadata hosts are refused
(`checkBrowserUrl`). The panel (`packages/web/src/components/WorkPanel.tsx`) already has an element-selection mode: click a point,
the server inspects the element, outlines it for the next screenshot, and the user adds a comment that is inserted into the composer.

Defects found against the master prompt:

1. **Address entry treated everything as a URL.** `navigate("github")` became `https://github/`; a phrase failed with "Not a valid URL".
2. **Selection copied unredacted page data**: `outerHTML` (up to 1,200 characters) and text with password/hidden input values,
   credential attributes, tokens in text, inline scripts and event handlers.
3. The page's text went into the prompt without saying it is untrusted data.
4. Not covered: shadow DOM, iframes, accessible role computation, DOM ancestry, a screenshot crop of the element.

## What was changed (tested)

| Change | Where | Tests |
|---|---|---|
| Omnibox: full address, domain (HTTPS; HTTP for localhost and IP), or search phrase (DuckDuckGo, query encoded, opened as a top-level page, no iframe, no scraping); non-web schemes and metadata hosts still refused; a domain that does not resolve falls back to a search | `packages/server/src/browser/omnibox.ts`, `BrowserController.open/navigate` | `tests/omnibox.test.ts` (9) |
| Selection redaction: input values, credential-named attributes, event handlers, script bodies, textarea content, key/token-looking strings; applied in `BrowserController.select`, before anything leaves the server | `packages/server/src/browser/selection-payload.ts` | `tests/selection-payload.test.ts` (8) |
| Validated selection payload (`browser_selection`, flagged `untrusted_page_content`) and a prompt form that fences page data as untrusted | same file (`buildSelectionPayload`, `selectionToPrompt`) | same |

The existing API route `/api/browser/navigate` and the agent's `Browser` tool both go through the new entry point, so the panel's address
bar and the agent get it without a UI change. The existing browser tests (`browser-tools.test.ts`, the address tests in
`api-key-and-panels.test.ts`) still pass.

## What was not done (stated, not hidden)

- The panel still builds its prompt text itself (`addSelectionToPrompt`); it does not yet use `selectionToPrompt`. The data it uses is
  already redacted at the server.
- Shadow DOM, iframes, accessibility-tree role, ancestry and screenshot crop are not captured; the selection reports only what the
  single `elementFromPoint` element offers. These are unsupported cases to be reported honestly in the UI.
- No evaluation against BrowserGym, Mind2Web, MiniWoB or WebArena (their licences and access rules were not reviewed); only the
  unit tests above and the existing local-page browser tests.
- The Omnibox search fallback was tested with a fake page, not a live DNS failure.

## OpenClaw's own browser

OpenClaw has a `browser` plugin (profiles, control auth, a Chrome extension relay) and `duckduckgo` web-search provider. Its source was
not read in depth (see `EXISTING_OPENCLAW_AUDIT.md`). The harness keeps its own sandboxed browser for the Browser panel; using
OpenClaw's browser surface for agent browsing is a possible later step, not a duplicate to build.
