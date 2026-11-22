# BROWSER_INTEGRATION_REPORT

First written 2026-11-16 from `docs/vci-brain/EXISTING_BROWSER_AUDIT.md` and `packages/server/src/browser/`. Updated 2026-11-16 after the
element-context, shadow DOM, iframe, element-picture and browser-to-prompt work (master brief deliverables 16 to 19). Everything listed
under "Evidence" was run; what was not run is listed under "Not verified or not built".

## What works now

**Browser and omnibox (deliverable 16).** One headless Chromium page (Playwright, fresh profile, so the user's sign-ins are not visible) is
shared by the Browser panel and the agent's `Browser` tool. Pages load over http(s) only; cloud-metadata hosts are refused. The omnibox
(`browser/omnibox.ts`) takes a full address, a domain (HTTPS; HTTP for localhost and IP) or a search phrase, which opens DuckDuckGo as an
ordinary top-level page (`https://duckduckgo.com/?q=...`, query encoded, no iframe, no scraping). A domain that does not resolve falls back
to a search. The search URL it builds was checked once against the live site (see Evidence).

**Element selection (deliverable 17)** (`browser/selection-script.ts`):

- Ordinary DOM, as before.
- **Open shadow DOM**, including nested components: the point is resolved through each `shadowRoot` in turn. The selector is a path with
  ` >>> ` between scopes (`#fancy >>> deep-chip >>> #chip`); `shadow.hosts` lists the hosts, outermost first.
- **Same-origin iframes**: the point is translated into the frame's coordinates and the element inside is selected
  (`#same >>> #frame-btn`). `rect` is always in the top page's viewport, so the outline and the picture line up. `frame.chain` and
  `frame.depth` say where it is.
- **Cross-origin and sandboxed iframes are reported as not inspectable and never faked.** The iframe element itself is selected,
  `frame.crossOrigin` is true, the origin (when the `src` says it) and a plain note are returned, and nothing about the frame's contents
  exists in the result. No picture is taken of such a frame, because its pixels cannot be redacted.
- **Closed shadow roots** are invisible to page script, so the host element is selected, and nothing inside is invented.
- **Element screenshot crop**: a PNG of just the element (4 px padding, clamped to the viewport), taken server-side. Before capture the page
  is masked and restored right after: typed values of text-like inputs, textareas, selects and contenteditable are made transparent, elements
  carrying a credential-named attribute are blanked, and text matching secret shapes is replaced by solid blocks, in the page, open shadow
  roots and same-origin frames. If the crop overlaps something that cannot be masked (a cross-origin frame, canvas, video, embed) no picture
  is taken and the reason is reported. The crop is held on the server with the selection and dropped when the selection is cleared.

**Context around the element (deliverable 18)**, all bounded and redacted:

- parent chain: up to 6 ancestors, nearest first, crossing shadow and frame boundaries, each with tag, id, classes (6), role and the layout
  styles that matter;
- siblings summary: count, index, up to 3 before and 3 after with tag, id, classes and at most 60 characters of text (none for inputs);
- computed styles: layout (display, position, offsets, z-index, overflow, flex and grid), spacing (margin, padding, gap), size (width,
  height, min and max), colour (colour, background, border colour, shadow, opacity), typography (family, size, weight, line height, letter
  spacing, alignment), border radius; default-looking values are left out, every value is capped at 200 characters;
- matched CSS rules: from every style sheet the page lets us read (inline, same-origin, constructed, and the shadow root's own), up to 14
  of the highest-priority ones, with selector, declarations (300 characters), source and the `@media` they sit in; media and supports rules
  that do not apply are skipped. Style sheets the browser will not let a page read (cross-origin without CORS) are counted in
  `unreadableSheets` so the gap is visible instead of silent;
- accessible role and name, computed in the page (explicit role, implicit role by element, `aria-labelledby`, `aria-label`, labels, `alt`,
  content, `title`). Field values are never used as a name.

**Browser to prompt, end to end (deliverable 19):**

- Selecting an element opens a card in the Browser panel (`web/src/components/BrowserSelectionCard.tsx`). The card calls
  `POST /api/browser/selection/prompt`, so the server builds the real block with `selection-payload.ts` from the redacted selection it
  holds, and the card shows that exact text, how many values were masked, and a thumbnail of the picture. The text is rebuilt on every
  keystroke of the comment, so the preview is never a guess.
- **Add to prompt** puts exactly the previewed text in the composer (which stays editable, and nothing is sent to the model until the user
  presses Send) and attaches the element picture only when the selected model's catalog entry says it accepts images. For a text-only model
  the card says so and sends text only. With no picture (cross-origin frame, nothing visible) it says why.
- The block starts with the user's instruction, then the page data, labelled as untrusted data and fenced; a page cannot close the fence
  (three or more backticks in page text are rewritten). The block is capped at 9,000 characters of JSON: matched rules, siblings, ancestors
  and HTML shrink in that order, instead of failing.
- **Redaction** (`browser/selection-payload.ts`): values of text-like, password and hidden inputs and textarea content; credential-named
  attributes (token, secret, password, api key, auth, csrf, session, bearer, signature, private); `<meta>` content for credential-named
  metas; inline event handlers; script bodies; `data:` URIs; provider key shapes (sk-, live keys, ghp_, github_pat_, glpat-, npm_, AKIA,
  AIza, xox), JWTs, bearer tokens, PEM private keys, 40+ character hex digests, credit-card numbers (Luhn-checked, so order numbers survive),
  US SSNs, `password=...` style assignments (the value must look like a value, so "Password: Enter" survives) and credential-named URL
  parameters (`?token=...`, `code=...`). Cookies, `localStorage` and `sessionStorage` are never read by any script here, so they cannot be
  sent; the tests prove none of their planted values appears anywhere.

## Evidence (commands actually run, 2026-11-16)

- `packages/server/tests/browser-context.test.ts` (25 tests, real Chromium, local fixture): shadow DOM (open, nested, closed), same-origin
  iframe with page-level geometry, real cross-origin iframe (second server on another port) reported as not inspectable with no inner
  content in the result, ancestors and siblings bounds, styles, matched rules including an `@media` rule that applies and one that does not,
  one unreadable cross-origin style sheet counted, role and name, the PNG crop (size, scroll-following, typed value blanked: the field's
  inside is one colour, with a control showing the same field unmasked has many), page restored after masking, and a planted-secret page
  checked on ten targets (password, typed token, card, secret text, credential attribute, URL token, whole form with hidden input, plain
  button with ancestors and siblings, same-origin frame, cross-origin frame).
- `packages/server/tests/selection-payload.test.ts` (extended) and `tests/browser-prompt-route.test.ts` (5 tests, fake browser, no Chromium):
  the new secret shapes with false-positive cases, bounds, fence safety, the preview route and the crop route.
- `packages/web/tests/e2e/browser-context.mjs` (new, real server in-process, real UI, headless Chromium, fixture with shadow DOM, a
  same-origin iframe, a real cross-origin iframe and planted secrets): drives the panel through each case, checks the preview equals the
  composer text, the attachment appears for a vision model and not for a text-only one, and no planted secret is in the preview, the
  composer or the displayed picture. The existing `run.mjs`, `settings.mjs` and `working.mjs` e2e scripts still pass.
- Deliverable 16 live check: the omnibox turned `harness studio browser test` into
  `https://duckduckgo.com/?q=harness+studio+browser+test`. One read-only GET of that URL (no cookies, redirects followed) returned HTTP 200,
  `text/html`, title "harness studio browser test at DuckDuckGo", no `Set-Cookie`, final URL identical. So the URL shape is a valid search
  URL today. A live request from a script says nothing about what the page looks like inside a Chromium window, and the unresolved-domain
  fallback is still only tested with a fake page, not a live DNS failure.

## Not possible, and why

- **Cross-origin iframe contents.** Browsers deliberately stop a page from reading another origin's frame; the tool reports the frame as not
  inspectable. (Playwright could read such a frame through the debugging protocol, but that would extract content the page itself cannot
  see and cannot be masked by the page-side redaction, so it is deliberately not done.)
- **Closed shadow roots.** Not reachable from page script; the host is selected and said to be the host.
- **Cross-origin style sheets** cannot be read by page script, so their matched rules are missing; the count of unreadable sheets is reported.
- **Masking pictures perfectly.** The picture masks typed values, credential-attribute elements and text that looks like a secret. It cannot
  mask a secret that is only inside an image, canvas or video (those areas block the picture), or text that is a secret but not shaped like
  one. The user sees the thumbnail and can untick the attachment.
- **Accessible name and role are an approximation** of the real accessibility tree (computed in the page, not by the browser's own
  accessibility engine), and a field labelled with words such as "Password" or "Token" has its name shown as `[redacted]` by the older
  credential-name rule.
- Selectors with ` >>> ` describe where an element is for the user and the model; they are not a Playwright selector (the agent's own
  `Browser` actions still use refs and CSS selectors, which pierce open shadow DOM but do not enter iframes).
- Page transforms (CSS `transform`/zoom on an iframe) are not compensated for when translating a point into a frame.

## Not verified or not built

- One run of `browser-context.mjs` failed on its first execution after the work was finished (the dumped page showed the shell without the
  Browser panel open) and was not diagnosed; it then passed on four consecutive runs. The likely cause is a cold Vite start, but that is a
  guess.
- No evaluation on public web-agent benchmarks (BrowserGym, Mind2Web, MiniWoB, WebArena); licences and access were not reviewed.
- OpenClaw's own browser plugin was not read in depth and is not used.
- The drawing tools (pencil, rectangle, text) are unchanged and still insert their own annotated screenshot text, not the redacted block.
