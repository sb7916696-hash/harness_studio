# Duplicate and unused code report (VCI BRAIN, Phase 0/1)

Audited 2026-11-12 at commit `9d8425b`. **Nothing was deleted or changed.** Every item below is a
candidate with its evidence. Removal needs approval and, for each item, the check listed in §5.

## 1. Method and its limits

`scripts/audit-unused-exports.cjs` reads all 292 source files (`packages/*`, including tests and
scripts), collects the 1,164 exported symbols, and looks for each name in every other file.
A name that appears anywhere else, even in a string, counts as used. So the script **keeps**
code that is dynamically loaded, referenced by config keys, or registered by name. It cannot see
references from outside `packages/` (for example, the browser or an MCP client calling an HTTP route).

| Category | Count | Meaning |
|---|---|---|
| unreferenced | 25 | appears nowhere outside its own definition |
| ownFileOnly | 173 | used in its own file only: the `export` keyword is unnecessary |
| indexOnly | 158 | only re-exported by an `index.ts`: public API with no consumer in this repo |
| testOnly | 104 | only tests use it: dead code, or a test hook |

Full lists: run `node scripts/audit-unused-exports.cjs out.json`.

## 2. The 25 unreferenced exports

**Types and constants (no runtime effect; removing the export is harmless):**
`CallMetadata`, `AgentResolution`, `ProviderRegistryEntry`, `SessionUsageView`, `WorkspacePutBody`,
`WorkspaceFilesQuery`, `SessionForkBody`, `SessionEventsQuery`, `SettingsResponse`,
`SettingsUpdateBody`, `HookView`, `BrowserSelectBody`, `TextBlock`, `Role`, `CommonPathSchema`.
Many are inferred-type companions of zod schemas that are part of the shared package's public API.
Recommendation: leave them.

**Functions and constants worth a decision:**

| Symbol | What the code says | Why it looks unnecessary | Replacement | Safe-removal check |
|---|---|---|---|---|
| `server/src/acp.ts` `listAcpModels` | starts an ACP session just to read its model list, then closes it | no caller anywhere; the model pool lists models without a live session | none needed | typecheck, lint, all suites |
| `server/src/router/acp-brain.ts` `liveSessions` | lists live sessions "for the Router panel" | the UI never calls it | none | same |
| `server/src/desktop-scan.ts` `registerDesktopBridge`, `desktopBridge` | a `Map` of per-app bridge objects | neither is called; the real bridge is `bridge.ts` `BridgeHub` | `BridgeHub` | same, plus the `DesktopBridge` type becomes unused |
| `server/src/router/snapshot.ts` `loadSnapshot` | reads a snapshot's `manifest.json` | nothing restores from a saved snapshot by path (`restoreSnapshot` takes a `Snapshot` object) | none | same |
| `harness/src/tools/index.ts` `createToolContext` | builds a bare tool context | no caller, not even tests | none | same |
| `web/src/lib/parts.ts` `partIsLive` | true while a transcript part is streaming | no caller | none | web build and E2E |
| `harness/src/platform.ts` `WINDOWS_SHELL` | the string `"cmd.exe"` | nothing reads it; shell choice is in `shell.ts` | `resolveShell` | same |
| `harness/src/index.ts` `HARNESS_VERSION` | `"0.1.0"` | nothing reads it; `VERSION` in `shared` is used | `VERSION` | same |
| `shared/src/index.ts` `APP_NAME` | `"the-vel"` | nothing reads it | none | same. **Relevant to the rename:** it carries the old name |

`registerDesktopBridge` and `desktopBridge` are the strongest dead-code finding: an unused parallel
of `BridgeHub`.

## 3. Duplicated implementations (verified in the code)

| # | Duplicate | Where | Notes | Recommendation |
|---|---|---|---|---|
| D1 | Two failure classifiers | `harness/src/routing/faults.ts` `classifyFault` (used by `agent-loop.ts`) and `server/src/router/availability.ts` `classifyUnavailable` (used by the router) | Overlapping word lists for quota and rate limits; the server one reads statuses and reset headers, the harness one does not | Converge later: the loop's fallback is for non-router providers, so this changes a public behaviour. Needs approval. |
| D2 | Two rankers and two scoring tables | `router/router.ts` `Router.rank` and `router/models.ts` `ModelRouter.rank`, each with its own `const FIT` | `ModelRouter.rank` calls `Router.rank` for the whole-task fallback, so both are live | Share one `FIT` table; keep both rankers (different candidate kinds). Low risk. |
| D3 | Three ways to send a real prompt to prove an agent | `Connections.tryWay` (connection ladder), `model-pool.ts` `runProbe` (pool test), `desktop-scan.ts` `testCliAgent` (UI "Test" button, `POST /api/router/scan/test/:id`) | Phase 1 already made a connection proof count as the pool's test. `testCliAgent` is still a separate path and is live: `RouterSection.tsx:120` calls it | Route the UI button through `Connections.connect(..., {force:true})`. Needs approval (changes a button's behaviour and cost). |
| D4 | Four call sites of the same device scan, two private caches | `findCliAgents()` in `desktop-scan.ts` (twice), `model-pool.ts`, `transports.ts`; `model-pool` and `transports` each keep a 60 s cache | The scan itself is cached on disk, so the cost is low; the risk is stale, inconsistent views | One shared cached accessor. Low risk. |
| D5 | Two per-call token records | `usage` table (reported counts, feeds the session usage view) and `invocations` table (every call, failures included) | Different purpose, overlapping rows | Keep both until the UI reads `invocations`. |

Not duplicates, although they look like it: `acpBrainStream` (live session, agent's edits refused)
and `runAcpAgent` (whole task, agent edits) share `AcpClient` and differ on purpose.

## 4. Other findings

- **Dependencies:** no unreferenced dependency in any package. `axe-core` (root devDependency) is used by
  `packages/web/tests/e2e/settings.mjs`. The check looked for the package name in sources, tests, scripts
  and configs; it did not run `depcheck` (it would need a download).
- **Stray top-level items, untouched:** `-p/` (empty, untracked, almost certainly a shell mistake);
  `ecommerce-demo/` (3,268 files, ignored by git: output of an earlier test project); `checkpoints/`
  (listed in `.gitignore` but 8 files are tracked); `report.md` (tracked).
- **Local-inference duplication:** none. The repository has no in-process model loader of any kind, so
  there are no conflicting model-loading mechanisms.
- **Background workers:** `Scheduler`, `ModelPool.watch` (15 min), the 30 min connection retry and the
  60 s ACP health check are distinct jobs; no two do the same work.

## 5. What a removal needs

For each approved item: (1) delete or unexport it; (2) `npm run build`; (3) `tsc` for server and harness;
(4) `npm run lint`; (5) all suites (providers 121, harness 288, server 313, security 66 at this baseline);
(6) for `web` items, the web build and the Playwright E2E. A removal that changes a number above is rolled back.

## 6. Decision requested

Approve any of: remove the 9 functions/constants in §2 (strongest: `desktopBridge`,
`registerDesktopBridge`, `listAcpModels`); unexport the 173 own-file-only symbols; do D2 and D4
(low risk); do D1 and D3 (behaviour change).
