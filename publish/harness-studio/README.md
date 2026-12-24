# Harness-Studio

A local, provider-neutral coding-agent harness with a web studio: one command starts the server on
this machine and opens the UI in your browser.

```bash
npm install -g harness-studio
harness-studio
# → http://localhost:4747
```

or, without installing globally:

```bash
npx harness-studio
```

Works from any folder: the folder you run it in is the workspace the agent operates on (change it
with `--workspace <dir>` or the folder picker in the app).

## What happens on the first start

- `~/.harness/` is created on this machine: `settings.json`, `agents/`, `commands/`, `plugins/`,
  `projects/` (per-project memory) and `data/` (sessions, checkpoints, logs, the API token).
- The server listens on `127.0.0.1:4747` and the browser opens the web studio.
- Nothing else is started: routing uses the provider key you configure in the app (Settings →
  Providers) or the coding CLIs and desktop apps it finds on the machine. Sessions and keys stay on
  this machine; the harness sends no telemetry and contacts only the providers and MCP servers you
  configure.

Running it from the Harness-Studio repository itself (`npm start`) uses that checkout's own
`.harness/` folder; the published package never copies that folder.

## Options

```
harness-studio [options] [workspace]

  --port <n>          port to listen on (default 4747, or HARNESS_PORT)
  --workspace <dir>   folder the agent works in (default: the current folder)
  --no-open           do not open a browser
  --background        run hidden and exit; log in ~/.harness/data/logs/server.log
  --version, -v       print the version
  --help, -h          print this help
```

| Environment variable | Purpose |
|---|---|
| `HARNESS_PORT` | Port to listen on (default `4747`). |
| `HARNESS_WORKSPACE` | Workspace folder, when not passed on the command line. |
| `HARNESS_NO_OPEN=1` | Do not open a browser (CI, remote shells). |
| `HARNESS_DATA_DIR` | Where sessions, logs and the API token live (default `~/.harness/data`). |
| `HARNESS_WARM_ACP=1` | Keep ACP agent sessions warm at start (off by default: laptop-friendly). |

## Requirements

- Node.js **22 or newer** (Windows, macOS or Linux).
- `better-sqlite3` and `node-pty` ship prebuilt binaries for the common platforms, so no compiler is
  needed for the server. The Browser panel additionally needs Chromium once:
  `npx playwright install chromium`.

## What's inside

- **Web studio** — chat with streaming output, tool calls, todos, sessions, a file browser, a
  terminal, context compaction and per-project memory; the built UI is served by the same process.
- **Universal Router** — picks between free provider models, local runtimes (llama.cpp, LM Studio,
  Ollama), the coding CLIs installed on this machine and calibrated desktop chat apps; paid models
  stay out until you allow them. It falls back in-turn when a model is busy, out of quota or down.
- **Extensions** — 70 connectors, MCP servers, LSP servers, skills, plugins and hooks.
- **Autopilot** — scans the machine once (results are kept for 3 hours and across restarts), lists
  each app's models, refreshes public benchmarks and wires what it finds into the router.

## Data and privacy

Everything runs on this machine. API keys live in the OS keyring (or an encrypted file vault when
none is available); plaintext keys in settings files are refused. The built-in web search uses one
search engine and nothing else. Desktop control is opt-in and is only used when you switch on the
desktop consent in Settings → Routing.

Harness-Studio may be used alongside Claude Code, OpenCode, Antigravity and other coding agents: it
reads their `--help` output and, with your consent, reuses their already signed-in CLI sessions; it
does not replace or modify their own configuration without asking.

## Notes

- The published package bundles the server, the agent loop, providers and shared DTOs as plain
  JavaScript under `dist/`; third-party dependencies are installed by npm as usual.
- Third-party notices: see `THIRD_PARTY_NOTICES.md` in this package.
