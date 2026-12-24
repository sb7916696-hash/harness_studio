# The bridge, session naming, and model and effort choice

OpenClaw is the routing brain; Harness-Studio (the harness) is the head that owns every tool call and file write. For the user they are one system.
Everything below is worked out by the system itself from the apps' own listings and help, the benchmark module and a generic name analysis:
nothing needs a hand-written per-app or per-model list.

Code: `router/control.ts` (the one control surface), `router/controls.ts` (`controlFor`, the hub), `router/cli-control.ts` (CLI agents),
`router/purpose.ts`, `router/bridge.ts`, `router/effort.ts`, `router/route-prep.ts`, `router/levels.ts` (name analysis), `router/cli-text.ts`
(text-command protocol), wiring in `router/models.ts`.

## 1. How a session is made and named

Every task that opens an app starts a NEW session or chat, never a resumed one, named after its purpose.

1. `purposeTitle(prompt, facts?)` (`router/purpose.ts`) makes the name. No model call, so the same input always gives the same title.
   Shape: `<Intent>: <key phrase>`, at most 60 characters (`Fix: login bug in auth.ts`, `Tests: unit tests for the parser module`).
   The intent comes from the routing brain's facts when it gave them, else the keyword classifier of `outcomes/intent.ts`. The phrase is the first
   meaningful clause of the request plus the file it names. Secrets are removed with the redaction of `browser/selection-payload.ts`, anything that
   still looks like a key is dropped, pasted code and file contents never enter a title, and sentences that try to instruct the model are skipped.
2. The harness's own session: a session still called `New session` is renamed to the purpose when its first prompt is sent
   (`session/manager.ts`). A title the user set is never overwritten.
3. CLI agents: `CliControl.newSession` passes the app's own session-name option, only when that agent's `--help` lists an option named
   `--name`, `--session-name`, `--title` or `--label` that takes a value (`detectNameOption`). Detected on the real help texts of Claude Code
   (`--name`), Copilot (`--name`), Goose (`--name`) and OpenCode (`--title`); Codex, Gemini, Qwen, aider, Cline, Hermes and agy list none, so their
   title travels in the task and in the sandbox record. The title is made safe for a command line (`argSafeTitle`). Resume and continue flags stay
   forbidden: `cli-text.ts` checks the whole line, including these extra arguments, with `forbiddenIn` (`run-sandbox.ts`) before anything starts.
4. Every CLI call also writes the title into its run sandbox's `record.json` (`title`, `freshSession`).
5. Desktop apps and chatbots: `AppControl.newSession({title})` (implemented by the desktop driver, `desktopControlFor`).

The Live tab's "Recent routing" shows the title; the decision log keeps `title`, `mode`, `model`, `effort`.

## 2. The bridge: native or bridge

`planBridge(capabilities, taskNeeds, settings)` decides per candidate.

* **native**: the app can do what the task needs by itself (files, terminal, web, images, enough input room) AND the user's "harness-owned
  writes" setting allows it (`RouterSettings.mayActDirectly`, the same rule as `wayMayAct` in `connect.ts`; not duplicated).
* **bridge**: anything else. `explain.mode` and `explain.reasonsForBridge` say why, and the route's visible thinking note repeats it.

What a task needs is read from the request (`taskNeedsOf`: file names and file words, terminal words, URLs, attachments, length). A CLI agent's
capabilities (`CliControl.capabilities`) say files and terminal are its own only when its way in is an acting mode AND direct access is allowed;
otherwise it is used in text-command mode (`cli-text.ts`) and Harness-Studio does every file and command.

In bridge mode, for every transport that uses the `<tool_call>` text protocol:

1. **Context supply** (`supplyContext`): the files the request names are inlined up front, inside the project only, secrets redacted, binary and
   huge files skipped, within 40% of the app's input limit, with a note of what was left out and the Read tool for the rest.
2. **Input fitting** (`fitInput`, `textModeReport`): a prompt over the app's limit is cut in the middle (system prompt and conversation share the
   limit in the proportion the old fixed numbers had, `inputLimits`), and the prompt says what was dropped. For an app that keeps the conversation
   (`persistentChat`) the long material is sent in numbered parts, each marked "Do NOT answer yet", then the real instruction.
3. **Relay loop**: the model's `<tool_call>` blocks are run by the harness's own permission engine and checkpoints; results return as the next
   message of the SAME chat (`relayChat`, for chats that keep the conversation) or inside the next step's prompt (CLI agents, one fresh session per
   call). Only a well-formed call naming a tool the harness offers is acted on.
4. **One supply retry**: a reply with no tool call that clearly says the app could not reach something (cannot access files, cannot browse, asks the
   user to paste) triggers ONE more round that supplies it. `MAX_BRIDGE_ROUNDS = 2` counts the first answer and the retry; never a loop.
5. Everything the app says is untrusted data; tool results go back marked as data.

## 3. Models and efforts

* `listModels` reports what the app offers this user and which models are usable (a locked model is listed with its reason). For CLI agents the
  models come from the model pool, i.e. the app's own listing (OpenCode `models`, Codex's model cache, Claude's aliases, ...), and the efforts from
  the app's help or its cache (`inventory/apps.ts`).
* One candidate per usable model, key `<app>/<model>`; a locked or unusable model is left out with the reason and never selectable.
* **Levels** (`levels.ts`, five levels LOW, MEDIUM, HIGH, MAX, EXTRA). Derived at every ranking, never cached, so a benchmark refresh, the autopilot's
  rediscovery or a changed override applies to the next prompt with no restart:
  1. the user's override;
  2. the benchmark score (`benchmarks` scoreFor/scoreDetail, calibrated thresholds in `LEVEL_TABLE`);
  3. otherwise a NAME ANALYSIS (`NAME_CUES`, `analyzeModelName`): size or tier words give LOW (nano, mini, lite, flash, haiku, small, fast, turbo,
     instant, air ...), MEDIUM (sonnet, base, standard, chat, medium, plus) or HIGH (pro, opus, ultra, max, reasoner, thinking, large, the o-series,
     r1). A small word with a large word (flash + thinking) is MEDIUM; a version number only orders models of one family and tier
     (`versionRanks`, a small score tie-break). Always labelled `estimate`, with its reasons, capped at HIGH: MAX and EXTRA need a benchmark or the
     user's override. A name with no cue stays at the catalog default and is flagged `unmeasured`.
* **Which model**: the level's fit for the task (`LEVEL_FIT`, easy/medium/hard) ranks the models: hard work takes the HIGH, MAX or EXTRA one, easy
  work a LOW or MEDIUM one.
* **Effort** (`chooseEffort`, `effortRank`): easy takes the lowest of minimal/low/medium the app lists, medium takes medium or else high, hard takes
  the highest of high/xhigh/max. Never above what the app lists, unknown words are never guessed, and an app that lists none gets none. A CLI agent's
  effort option is read from its help (`--effort`, `--reasoning-effort`, `--reasoning`, `--thinking`, `--variant` with a list of levels) or, when
  the help documents `-c, --config <key=value>`, the config override `model_reasoning_effort` (Codex) with the levels from its model cache.
* **Applied and verified** (`prepareApp`): `AppControl.select({model, effort})` runs before the send and what the app reports back is compared. A
  failed check falls to the app's current model with a note, never silently. For a CLI the "select" is the verified flags for the next run (a CLI has
  no live setting to read back): the model must be in the app's listing and usable, the effort must be one the app lists, otherwise no flag is passed.
  The result is in `explain.model` / `explain.effort`, in the visible thinking note and in the decision log.

## 4. Data you can edit

* `NAME_CUES` (levels.ts): the size and tier words.
* `LEVEL_TABLE`, `LEVEL_FIT` (levels.ts): thresholds and the fit per task.
* `EFFORT_ORDER` (control.ts) and `WANT` (effort.ts): effort words and what each task wants.
* `CONFIG_EFFORT_KEYS` (cli-control.ts): the config key a `-c` override takes for effort.
* `NEED_CUES`, `CANNOT` (bridge.ts): the words that say a task needs files, a terminal or the web, and that a reply could not reach something.
* `LABEL` (purpose.ts): intent word to title label.
* Per-agent session flags: `run-sandbox.ts` `AGENT_POLICY` (forbidden and ephemeral flags). Help fixtures: `tests/fixtures/help/<agent>.txt`.

## 5. What is not possible, and why

* A CLI agent has no live selector to read back: the model and effort are verified against the app's own listing and help, not against a
  setting the app echoes. The answering model is the one asked for unless the app reports another.
* An app whose help lists no name option (Codex, Gemini, Qwen, aider, Cline, Hermes, agy) cannot show the title as a session name; it travels in the
  task and in `record.json`.
* An effort option whose help lists no levels (aider's `--reasoning-effort`) gets a level only when the app's cache or config names them.
* The text-command bridge cannot make an app do what its transport forbids: apps with no way in are not used.
* MAX and EXTRA cannot come from a name: only from a benchmark score or the user's override.
* The relay loop for apps that keep the conversation (`relayChat`) is a function over a `BridgeChat` (send a message, get the reply); the desktop
  driver supplies that chat. CLI agents use the harness's own session loop as the relay.
