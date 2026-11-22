# AI_APPLICATION_DISCOVERY_REPORT

Written 2026-11-16 from `docs/engineering/PART2_UNIVERSAL_ROUTER.md`, `docs/PROJECT_STATUS.md`, `docs/engineering/DEVICE_MODEL_INVENTORY.md`,
`packages/server/src/agents.ts`, `desktop-scan.ts` and `inventory/`. Nothing was run for this report; live results below are
copied from `PROJECT_STATUS.md` (a run on this PC on 2026-11-09) and are dated.

## How applications are found

1. CLI agents (`agents.ts`): built-in definitions, unknown agents on PATH (their own `--help` is read), a catalog of 113 agents built from
   GitHub READMEs (`cli-catalog.json`), and the official ACP registry snapshot (45 agents, installed ones only; nothing is downloaded).
2. Desktop and other AI apps (`desktop-scan.ts`, `app-registry.json`): uninstall entries, App Paths, Start Menu shortcuts, install folders,
   PATH, npm globals, config folders and running processes. An unrecognised AI-like app is listed as a candidate, not skipped. Finding an
   app does not mean it is connected.
3. Models on the device (`inventory/`): app-listed models, local runtimes on localhost (Ollama, LM Studio, llama.cpp and others), model files
   on disk, and models named in app config files. Credentials are never read or output. Reads are local, no GUI automation.

## How an app is connected

A connection ladder tries the best way first and proves each with a real small task: CLI-ACP, LOCAL-HTTP, MCP-SERVER, CLI-HEADLESS, PTY
(last). A connection is never driven through a sign-in screen. Apps without an API, CLI or server are reported as not connectable.

## Live result on this PC, 2026-11-09 (from PROJECT_STATUS.md)

16 agents found in 4 to 17 seconds. Connected: GitHub Copilot CLI, Antigravity, Mistral Vibe (ACP), Codex CLI and vibe (headless).
Not signed in: Claude Code, auggie, iFlow. Allowance used up: OpenCode, Goose. No way found: Gemini CLI, Qwen Code, Hermes, cline, Freebuff, Aider,
each with the agent's own stated reason.

## Tests

`agents.test.ts` (2), `connect.test.ts` (13), `desktop-scan.test.ts` (6), `inventory.test.ts`, `inventory-apps.test.ts` (12). Counts are from
`it(` / `test(` lines in the files; the recorded full server suite is 44 files / 460 tests passed.

## Not verified or not built

- The 2026-11-09 table is a week old and was not repeated for this report. Sign-in and allowance states change.
- Per-application discovery of models, providers and effort levels for every app is not built.
- Desktop apps with no API or CLI cannot be connected (by design, no GUI automation).
- OpenClaw as an installed CLI agent in the catalog was never tried as a connected application.
