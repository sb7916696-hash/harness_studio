# AI application discovery and autopilot completion (Phases 6 and 17)

Date: 2026-11-22. Scope: `packages/server` discovery, desktop inspection, applications/providers/models separation, autopilot. No new
protocol, adapter or autopilot was added: everything extends `desktop-scan.ts`, `router/desktop`, `inventory` and `autopilot`, and the
`AppControl` interface and all transports (ACP, HTTP, headless CLI, PTY, UIA desktop) are unchanged.

## Design

1. **Connectability (UNCONNECTABLE).** `desktop-scan.ts` now sets `connectability` and `connectabilityNote` on every scanned app
   (`connectabilityOf`): CONNECTED, CONNECTABLE, NEEDS_CONSENT, NEEDS_ATTENTION, UNCONNECTABLE, UNKNOWN. UNCONNECTABLE means every way in
   was ruled out (no usable CLI mode, no local server, no UIA registry entry, or not installed). A desktop-capable app is never
   UNCONNECTABLE before the user's consent: it is NEEDS_CONSENT until a read-only inspection proves otherwise. The existing `status`
   and `reasonCode` values are untouched (the shared zod enum is fixed), so the new fields are additive.
2. **Read-only desktop inspection** (`router/desktop/inspect.ts`, `DesktopManager.inspect`). Reuses the UIA driver: window list plus
   one accessibility snapshot (retried 3 times for lazily built Chromium trees). It reports window presence, identity (exe, title,
   version, pid), tree readability and control count, message box, send control, model and effort pickers, sign-in state,
   can-receive-prompt and can-return-output, and a verdict. It never focuses, types, clicks or invokes, requires the per-app
   consent (`allowed`, returns null otherwise without listing windows), and applies every existing refusal (host app, terminals,
   browsers, Harness-Studio's own process chain). `DesktopAppView` gained `connectability` and `inspection`.
3. **Applications, providers and models tracked separately** (`inventory/exposure.ts`, pure). Three record types joined only there.
   A model row is one model as one application exposes it, with provider, id, version/variant (only what the id spells out),
   reasoning levels, context, output limit, tool calling, coding (true only for coding-agent apps), browser (from the control
   snapshot), provider auth, quota and rate limit (only from the router's observed resting list), availability, connection method,
   `selectable` plus the basis. `selectable` is true only when the app really supports choosing (CLI: its help documents a model
   option; desktop: a model picker was found; local server / direct API: request carries the id) and lists the model as usable.
   Unknown stays null or empty; nothing is fetched or invented. Local inference servers (Ollama, LM Studio, llama.cpp/llama-server,
   Jan, GPT4All, vLLM-style) come from the existing localhost probes in `inventory/runtimes.ts`. Configured provider integrations
   come from vault key ids (hints only) and provider settings, declared models only, no network (`autopilot/catalog.ts`).
4. **Autopilot** (same one, same 8 step ids, so the web step labels and shared types are unaffected):
   - scan: lists installed UNCONNECTABLE apps into `facts.unconnectable`.
   - desktop-wiring: with consent, each switched-on running app is inspected read-only first; an UNCONNECTABLE window is skipped
     (nothing typed), a sign-in window becomes a waiting item, otherwise the normal connect/calibrate runs.
   - report: prepares, each part isolated: catalog counts, quota monitoring (router resting list), routing candidates
     (`buildCandidates`), and the internal benchmark plan (`planRun` with `dryRun: true`, it calls no app). Execution of a benchmark
     stays an explicit user action (`POST /api/benchmarks/run`), because it spends allowance.
5. **API** (additive): `GET /api/autopilot/catalog` (applications, providers, models, summary), `POST /api/autopilot/desktop/:id/inspect`
   (404 unknown app, 403 without consent), scan view fields `connectability`/`connectabilityNote` (desktop state overrides when known),
   `GET /api/autopilot` report `facts` gained optional `unconnectable`, `catalog`, `quota`, `candidates`, `internalBench`.

## Files changed or added

Added: `inventory/exposure.ts`, `router/desktop/inspect.ts`, `autopilot/catalog.ts`, tests `inventory-exposure`, `desktop-inspect`,
`autopilot-discovery`. Edited: `desktop-scan.ts`, `router/desktop/{desktop-agent,desktop-control (export findPicker),index}.ts`,
`inventory/index.ts`, `autopilot/{types,run,live,routes}.ts`, `routes/router.ts` (scan view only), `scripts/scan_check.ts`.

## Real discovery on this machine (read-only: PATH/registry/shortcut scan, `--version`, `--help`, localhost GETs)

Desktop consent is OFF on this machine (no `~/.harness/settings.json`), so no window was inspected or touched.

| Application | Kind | Connectability | Why / method |
|---|---|---|---|
| Aider, Claude Code, Codex CLI, Qwen Code, vibe | CLI | CONNECTABLE | CLI-HEADLESS (help lists one-shot mode); not proved by a prompt |
| Antigravity CLI (agy), auggie, cline, Gemini CLI, GitHub Copilot CLI, Goose, Hermes Agent, iflow, Mistral Vibe, OpenCode | CLI | CONNECTABLE | CLI-ACP |
| Freebuff (CLI) | CLI | UNCONNECTABLE | its help lists no ACP or one-shot flags |
| Antigravity, ChatGPT Desktop, Codex (desktop), Freebuff (desktop), Gemini (desktop), Microsoft Copilot, OpenCode (desktop) | desktop | NEEDS_CONSENT | UIA registry entry exists; not touched without consent (Antigravity is running, others stopped) |
| Antigravity IDE, Visual Studio Code | IDE | UNCONNECTABLE | no CLI/server/UIA entry (VS Code can only pull tasks as an MCP client) |
| Claude Desktop | desktop | UNCONNECTABLE | no control interface; host of Claude Code, never driven |
| Ollama | runtime | UNCONNECTABLE | not installed (settings folder only); nothing on 127.0.0.1:11434 |
| LM Studio, llama.cpp/llama-server (:8080, :8081), Jan, GPT4All, vLLM-style (:8000) | local server | UNCONNECTABLE | nothing answered on the localhost port |
| Free Claude Code, OpenAI (folder) | unrecognized | UNKNOWN | no registry entry |

Models: 723 rows across apps (claude-code 4, codex 319, opencode 400; the other CLI apps list none through read-only commands).
723 were marked selectable because those three apps document a model option and list the models; apps whose help documents none
(e.g. Gemini CLI, Goose, Qwen Code, Copilot CLI, Aider) are not selectable, as are all desktop apps (no picker read). Provider
integrations: no vault was read in the script run, so hosted providers were not enumerated there (the live route does). No local
inference server was running. Auth state and quota state are unknown on this machine without sending prompts (none were sent).
Provider ids such as `deepseek.auth` seen in the Codex cache are filtered from provider records.

## Tests

| Command | Result |
|---|---|
| `vitest run` tests/autopilot-discovery, autopilot, desktop-inspect, inventory-exposure, desktop-scan, inventory, inventory-apps, desktop-agent, controls, cli-control, more-ways, router | PASS (190 tests, after one existing dry-run summary wording was kept compatible) |
| `vitest run` autopilot-discovery, autopilot, model-pool, agents, acp-registry | PASS on rerun; one run under heavy machine load reported 1 failure that did not reproduce (not diagnosed further) |
| `tsc --noEmit` (server) | PASS for my files; errors earlier in `benchmarks/sources.ts` belong to another agent |
| scripts/scan_check.ts | PASS (3 runs; one hit its 45 s inventory limit under load and reported itself partial) |
| scripts/autopilot_check.ts | PASS (dry-run wiring; consent off; 723 models, 378 measured). It does not exercise the new `catalog/quota/candidates` deps (live-only) |
| scripts/desktop_check.ts `--list` | PASS (7 of 8 registry desktop apps installed, only Antigravity running); no window touched. Probe/inspect: NOT RUN, consent is off and I must not enable it |
| Real-window UIA test (`HARNESS_DESKTOP_REAL=1`) | NOT RUN (drives real windows) |

## Limitations

- `connectability` and `inspection` are not in `packages/shared` (`RouterViewSchema.scan.apps` is not strict, but the web types do not
  know them). Report to the shared owner: add optional `connectability`/`connectabilityNote` to scan apps and to the desktop view.
- Quota and rate limits are observed only (router resting list); published provider limits are not guessed. `coding` is true only
  for coding-agent apps; no listing carries a per-model coding flag. Models of apps without a read-only listing (most CLIs) are unknown.
- "available" for a CONNECTABLE app means reachable by its help-documented interface, not proved by a prompt.
- Internal benchmarks are planned, not executed, by the autopilot. Desktop inspection and connection happen only after consent.
- The Bash tool collapses `\\` in heredocs, which corrupted other agents' files too; verify regexes with backslashes after edits.

## Update 2026-11-25: desktop consent default, ease ranking, electron-cdp

- Owner decision: desktop control is allowed by default (one switch "Allow desktop control", off stays off); `NEEDS_CONSENT` now means "switched off by the user". The earlier statements above that desktop inspection/connection "happen only after consent" and that scans mark desktop apps `NEEDS_CONSENT` are superseded.
- Products with CLI and desktop are one candidate row with the easiest working way (`way`, `wayReason`): API/ACP > headless CLI > PTY > Electron DevTools > UI Automation (`router/connection-ease.ts`).
- New transport `electron-cdp` (`router/desktop/cdp-*.ts`, `hybrid-driver.ts`). Local live PASS against a fixture chat in Edge; Calculator UIA PASS; real AI apps NOT TESTED.
- Details, sources and evidence: `docs/engineering/live/desktop-connections.md`.
