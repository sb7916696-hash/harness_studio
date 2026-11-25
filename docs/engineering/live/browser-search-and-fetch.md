# Browser search chain and model web tools

Date: 2026-11-25. Branch recovery/stabilise. Port 4851 owner; nothing was left running there. Test classes: **unit** (fake pages / no network), **local** (local http servers), **real internet**, **mock**. Status: PASS / FAIL / NOT TESTED / BLOCKED.

## A. Live engine results (this machine, 2026-11-25, query "open source web browser", one request per engine, 2.5 s apart; class: real internet)

| Engine (page used) | Headless Chromium (Playwright) | Headed Chromium | Plain HTTP, honest UA (documented interface) |
|---|---|---|---|
| DuckDuckGo `duckduckgo.com/?q=` | BLOCKED: lands on `/static-pages/home-error/418.html` (HTTP 200 page) | PASS (results) | n/a |
| DuckDuckGo HTML `html.duckduckgo.com/html/` | BLOCKED 403 | not tried | PASS (5 results) |
| DuckDuckGo Lite `lite.duckduckgo.com/lite/` | BLOCKED 403 | not tried | PASS (5 results) |
| DuckDuckGo Instant Answer API | n/a | n/a | PASS reachable, 0 results for general queries (knowledge answers only) |
| Bing `bing.com/search?q=` | PASS (10 `li.b_algo`; first attempt hit ERR_NETWORK_CHANGED, network flaky) | not tried | not used (no documented keyless API) |
| Brave Search `search.brave.com/search` | BLOCKED: HTTP 429, "Captcha - Brave Search" | PASS (results) | not used (API needs a key) |
| Startpage `startpage.com/do/search` | BLOCKED: `error-pages/blocked.html` "Access Temporarily Suspended" | not tried | not tried |
| Mojeek `mojeek.com/search` | BLOCKED 403 "network appears to be sending automated queries" | not tried | not tried |
| Google `google.com/search` | BLOCKED: `/sorry/index` "unusual traffic" | not tried | not tried |
| Wikipedia `en.wikipedia.org/w/index.php?search=` and MediaWiki API | PASS | not tried | PASS (API, 5 results) |

Reading: headless is refused by DuckDuckGo and Brave but headed passes, so the block is headless detection, not the IP. Headed was only probed manually (the controller starts Chromium headless; adding a headed mode was not done). Nothing was evaded: no UA/stealth change, no captcha attempt. Evidence: probe scripts' console output of this session (scratchpad), plus the `LIVE-CHAIN` line below.

## Chain design (omnibox)
- `packages/server/src/browser/search-engines.ts`: default order DuckDuckGo, Bing, Brave, Wikipedia, Mojeek, Startpage, Google. Queries go through `URLSearchParams` (encoded), pages open as normal top-level pages (no iframe, no undocumented endpoint).
- After each load the page is judged (`detectChallenge` from the harness): HTTP 403/418/429/503, challenge URLs (`/sorry/`, `home-error`, `error-pages/blocked`), and captcha / "unusual traffic" / "verify you are human" text when no result element is present. A challenge marks the engine **blocked** (30 min cooldown), a network failure **unreachable** (2 min); the next engine is tried. If only challenge pages remain the response has `challenge: true` and says nothing was bypassed; if all engines are paused no request is sent.
- Response `navigation` carries `engine`, `skipped[]`, `challenge`; the panel shows the notice ("Searched Bing for ... (DuckDuckGo: bot check: ...)").
- Preference: `GET|PUT /api/browser/search` stores `browserSearch {preferred, disabled}` in the user settings (settings controller); a dropdown ("Auto" or an engine) in the browser panel; `DELETE /api/browser/search/health` clears cooldowns. The same preference is passed to the model's `WebSearch`.
- Live: `HARNESS_LIVE_BROWSER=1 npx vitest run tests/browser-live-fallback.test.ts`: engine Bing, skipped DuckDuckGo ("bot check: challenge page (/static-pages/home-error/418.html)"), `challenge:false`, URL `https://www.bing.com/search?q=open+source+web+browser`. **PASS, real internet (real headless Chromium).** The unresolvable-domain fallback test also PASS.

## B. Model tools (`packages/harness/src/{net,tools}`)
- `WebSearch`: documented keyless engines over plain HTTP: DuckDuckGo HTML, DuckDuckGo Lite, Wikipedia search API, DuckDuckGo Instant Answer; same health memory and challenge detection; honest User-Agent; the reply names the engine and skipped ones; results in `<untrusted_search_results>`. Live: **PASS**, DuckDuckGo answered 5 results over HTTP. Optional keyed providers via the vault: NOT IMPLEMENTED (no key available to test; only documented as a later extension).
- `WebFetch`: GET with 30 s deadline, 5 MB cap (after decompression), at most 5 redirects, text/HTML/JSON/XML only (checked before the body is read), readability-style HTML to Markdown (scripts, styles, nav, hidden elements, comments and invisible characters dropped), output inside an `<untrusted_web_content>` fence that cannot be closed from inside; instruction-like phrases are flagged.
- `WebCrawl`: same-site BFS, limits on pages (<=50), depth (<=3), bytes, seconds; robots.txt obeyed (longest match, wildcards, `$`, Crawl-delay; 404 = allow, 5xx/unreachable = do not crawl), pause between requests (default 1 s), URL de-dupe, binary extensions skipped.
- **SSRF guard** (`net/ssrf.ts`, `net/guarded-fetch.ts`): only http/https, no embedded credentials, no metadata hosts; every resolved address must be public: blocks 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 0/8, CGNAT, ::1, fe80::/10, fc00::/7, IPv4-mapped forms; checked before the request, **again in the socket's own DNS lookup** (no check/use gap) and before **every redirect hop**; `file:`, `javascript:`, `data:` refused. Loopback is allowed only through a test hook (`extra.webAllowLoopback`), which never lifts the metadata block.
- Permissions: `WebFetch`/`WebSearch`/`WebCrawl` are category `web` (ask in default mode, deny in plan); `WebCrawl` shares the domain rule matching. Fetched content cannot change permissions (it is only returned as text in a fence).

## Tests
| Area | File | Class | Status |
|---|---|---|---|
| SSRF, redirects, caps, content type, gzip bomb cap, abort, extraction, fence, tools, robots, crawl limits and delay, challenge detection, health, search chain over stand-in engines, permissions | `packages/harness/tests/web-tools.test.ts` | unit + local servers | PASS (full harness suite 23 files / 322 tests PASS) |
| example.com fetch, docs.python.org redirect fetch, metadata/localhost refusal, depth-1 crawl, WebSearch | `packages/harness/tests/web-tools-live.test.ts` (`HARNESS_LIVE_WEB=1`) | real internet | PASS (5/5) |
| Engine chain with fake pages: 418 skip, cooldown, 200-captcha, 429, preferred/disabled, all-blocked, unreachable, loading, tabs, preference route | `packages/server/tests/browser-search-chain.test.ts` | unit | PASS (9/9) |
| Real Chromium search chain + domain fallback | `packages/server/tests/browser-live-fallback.test.ts` (`HARNESS_LIVE_BROWSER=1`) | real internet | PASS (2/2) |
| Settings -> Routing tabs | `packages/web/tests/e2e/router.mjs` | local UI, mock | PASS (36 assertions) |
| Server suite | `packages/server` | mixed | 1266 PASS, 1 FAIL in `quota-production.test.ts` (router quota wiring, another agent's area, unrelated to browser/web) |

## C. Browser panel
- `loading` in the status response (navigation in flight, or `document.readyState` not `complete`) and a "Loading..." indicator in the panel. Unit PASS; UI NOT TESTED against a rebuilt server (dist not rebuilt; `npm run build -w @harness-studio/web` PASS).
- Multi-tab: controller now keeps a shared browsing context and a tab list (`tabs` in the status; new / switch / close routes; popups join as tabs). The existing single-`page` field is the active tab, so selection, screenshot, actions and the agent's `Browser` tool are unchanged. Unit PASS with fake pages; real-Chromium tabs NOT TESTED.

## D. router.mjs
Old script drove a screen that no longer exists (enable toggle, drain simulation buttons, DuckDuckGo benchmark links). Copied to `D:\recovery\stale\router.mjs.pre-routing-tabs`; rewritten to open Settings -> Routing and exercise every tab (hooks `routing-tab-*`, autopilot/brain/tasks/outcomes/performance content). Inventory tab is only click-tested (its scan is slow). Mid-task drain hand-over has no UI button now and stays covered by server tests.

## Not done / limits
- Keyed search providers (Brave API etc.) via the vault; headed browser mode for the controller; DuckDuckGo stays blocked in headless (chain skips it).
- Server `dist` not rebuilt; the running app needs a server build to expose the new routes.
- Robots rules apply to WebCrawl only; WebFetch is a single user-directed request.
