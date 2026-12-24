# Autopilot

Harness-Studio keeps itself wired. Nobody checks a benchmark by hand or writes per-app or per-model config: the autopilot (`packages/server/src/autopilot/`) finds every AI app on the machine, reads the models each offers, refreshes public benchmarks, derives each model's level (LOW/MEDIUM/HIGH/MAX/EXTRA) and wires the apps into the router, then repeats as apps, subscriptions and models change. Nothing in it is hard-coded per app or per model; it only calls the existing modules.

## What one run does (in order, each step fails on its own)

| Step | What it does | Skipped when |
| --- | --- | --- |
| `scan` | `scanDesktopApps` (via the router's shared scan): installed CLI, desktop and chatbot apps | scanned less than 15 min ago (and the result is still in memory) |
| `inventory` | `InventoryService.get(true)`: per-app models and effort options | read less than 15 min ago |
| `benchmarks` | `BenchmarkStore.refresh`: public leaderboards (read-only) | data younger than 24 h and no new unmeasured model; a failed attempt is not retried within 1 h. Every source failing is reported as `failed` and the run goes on |
| `levels` | every model's level through the shared `levelResolver`; counts measured (benchmark), estimated (name analysis), unmeasured, set by you; lists new models with level and basis | never |
| `cli-wiring` | `Connections.connect` for apps that are new, changed (version) or never tried. Never forced; the normal connection ladder (no terminal fallback) and its own probes are the only thing that runs. `connectAll` is not used because it would drop agents missing from a partial list | nothing new or changed |
| `desktop-wiring` | connects/calibrates consented desktop apps through `DesktopManager.connect` (see below) | consent off, no desktop service, nothing to connect |
| `brain` | OpenClaw `check()` and `warmUp()`; never touches secrets | the brain is off |
| `report` | saves the state file | never |

Each step returns `{step, status: ok|skipped|failed, durationMs, summary, details}`. A step has a time cap; an abort marks the remaining steps `skipped` and saves nothing.

## Schedule

* Once after start-up: it waits for the first CLI auto-connection to finish (start.ts passes that promise) and then a 20 s delay. It never blocks start-up.
* Every 15 minutes.
* Run now (UI button, `POST /api/autopilot/run`): also ignores the 15-minute freshness of scan and inventory. Benchmarks are never forced.
* When a routed prompt finds no usable candidate: one re-run, at most once per 5 minutes, and only on a server whose autopilot is scheduled.
* One run at a time (a second request joins the first); the loop never throws.

## Safety and consent

* The autopilot never drives a desktop app unless the user turned on the one-time consent (`router.desktopConsent` in the user settings file, off by default; Settings → Routing → Autopilot). The sentence the user agrees to: Harness-Studio may bring my consented desktop apps to the front and type a short test message into them. The per-app switches of the desktop panel can still switch an app off; an app is connected only when it is switched on and open, and is not retried within an hour.
* It never uses the PTY terminal path, never sends a real prompt to a CLI agent (only the probes the connection ladder already does), never spends paid quota and never calls a paid model. Benchmark refresh is read-only public data.
* No secret is configured, read or printed.

## State file

`<data dir>/autopilot-state.json`: last run time, last report, known apps and models with first-seen dates, per-step last success, consecutive failures per benchmark source, last desktop attempts. Written atomically (temp file + rename); a torn or foreign file is ignored and the next run counts as a first run. New = not in the state file yet.

## API and UI

* `GET /api/autopilot`: `{scheduled, running, desktopConsent, intervalMs, lastRunAt, nextRunAt, report, new, waiting}`
* `POST /api/autopilot/run`: starts a run, returns at once (202 started, 200 already running)
* `PUT /api/autopilot/consent` `{desktop: boolean}`

UI: Settings → Routing → Autopilot (consent switch, Run now, step list, New since last run, Waiting for you, next run) and a one-line status at the top of the Live tab. `npm run stack` calls the run once the harness is up and prints the first result line.

## Reading the report

Each step line is one fact: `ok` did its work, `skipped` had nothing to do (the summary says why), `failed` could not (the summary says what; the other steps still ran). "Waiting for you" lists only real items: an app that needs a sign-in, desktop consent off while desktop apps exist, a benchmark source that failed 3 times in a row.

`npx tsx scripts/autopilot_check.ts` runs one real reconcile on this machine read-only (real scan, inventory, benchmark refresh into a temp folder and level derivation; wiring and brain steps are dry-run) and prints the report.
