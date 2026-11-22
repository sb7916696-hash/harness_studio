# Device model inventory

One read-only report of every model this computer can reach: models apps list, models local
runtimes serve, model files on disk, and models named in apps' config files. The router uses it
to know what the user has, what is ready, what needs one step, and what fits this machine.

Code: `packages/server/src/inventory/` (scanner), `src/routes/inventory.ts` (HTTP),
`tests/inventory.test.ts`.

## API

- `GET /api/inventory` returns the report. Cached for 5 minutes; simultaneous callers share one scan.
- `POST /api/inventory/refresh` scans again now.
- Code: `scanInventory(options)` for a one-off scan, `InventoryService` for the cached one.
  Everything environmental is injectable: `home`, `env`, `fetch`, `exec` (GPU probe),
  `appModels`, `now`, and the bounds below.

The scan is async, never throws, and never blocks the server. A stage that fails or runs out of
time adds a line to `warnings`; the rest of the report is still returned (`partial: true` when a
bound was hit).

## What is scanned

| Source | Where | How |
| --- | --- | --- |
| `app-listed` | The model pool's list (`ModelPool.view()`), passed in as `appModels` | Reused, nothing is re-listed or called |
| `local-runtime` | Ollama `127.0.0.1:11434` (`/api/tags`, plus `/api/show` for the first 40 models: capabilities, context), LM Studio `:1234` (`/api/v0/models`, falling back to `/v1/models`), llama.cpp / llamafile `:8080` `:8081`, Jan `:1337`, GPT4All `:4891`, OpenAI-compatible `:8000` | GET (and Ollama's read-only `/api/show` POST), localhost only, 1.5 s timeout each |
| `on-disk-file` | Ollama manifests + blobs (`~\.ollama\models`, or `OLLAMA_MODELS`), LM Studio (`~\.lmstudio\models`, `~\.cache\lm-studio\models`), Hugging Face hub cache (`~\.cache\huggingface\hub`, `HF_HOME`, `HF_HUB_CACHE`), GPT4All and Jan folders, `%LOCALAPPDATA%\llama.cpp`, and loose `.gguf` files in Downloads, Documents, Desktop, `~\models`, `~\ai`, `C:\models`, `D:\models` and any `extraModelDirs` | Names, sizes, Ollama manifest JSON + its small config blob, Hugging Face `config.json`, and the first 512 KB of a GGUF file (its metadata header: architecture, size label, context length, file type) |
| `app-config` | OpenCode (`~/.config/opencode/opencode.json[c]`), Claude Code (`~/.claude/settings.json`), Codex (`~/.codex/config.toml`), Gemini CLI, aider (`~/.aider.conf.yml`), Continue (`~/.continue/config.json|yaml`) | Provider id, model names, base URL, and a yes/no for "a credential field exists" |

## What is never read or output

- API keys, tokens, passwords, cookies, auth files (`auth.json`, vault, keyring). Config readers pick
  fields by name (provider, model, base URL); they never iterate a credential field's value.
  Any field name matching `key|token|secret|passw|auth|bearer|credential|cookie|session|signature|cert`
  is skipped when read generically, and dropped from the final report if it ever appears.
- URLs keep scheme, host and path only: user info, query and fragment are removed.
- Every string in the finished report is scrubbed for key shapes (`sk-…`, `AIza…`, `ghp_…`,
  `xox…-`, JWTs, `Bearer …`, 40+ hex characters except `sha256-` digests).
- Model weights are never read (only a GGUF header). No file is written. No network except
  localhost. No GUI automation, no admin, no registry writes.

## Report shape

`InventoryReport` (see `inventory/types.ts`):

- `machine`: `ramTotalBytes`, `ramFreeBytes`, `cpuCores`, `cpuModel`, `gpus[{name, vramBytes|null, source}]`,
  `vramBytes` (largest known), `diskFree[{drive, freeBytes, totalBytes}]`. GPU memory comes from
  `nvidia-smi` or the display-adapter registry key; when neither gives a size it is `null`.
- `runtimes`: each probed runtime with `running`, `modelCount`, `error`.
- `models[]`: `id` (`owner/modelId`), `name`, `source` + `alsoSeen`, `owner`, `provider`, `location`
  (URL), `diskPath`, `blobId`, `sizeBytes`, `format` (gguf | safetensors | ollama-blob | onnx | remote | other),
  `quantization`, `parameterSize`, `contextWindow`, `toolCalling` / `vision` / `reasoning` (`null` = not stated),
  `purpose` (chat | embedding | image | speech | unknown), `local`, `access`
  (`ready` | `needs-login` | `runtime-not-running` | `file-only-not-served`), `accessNote` (one plain sentence),
  `fitsThisMachine` (`yes` | `tight` | `no` | `unknown` | `not-applicable` for hosted) with `fitNote`,
  and `duplicateGroup`.
- `summary`: `headline`, `totals` (by source, access, owner; disk bytes with each blob once),
  `readyNow`, `needsStep` (grouped by owner and state), `filesNoRuntimeServes` (with which runtime could
  serve each), `duplicates` (with bytes wasted), `bestForCoding` (`rules` and up to 5 `picks` with score,
  confidence and reasons).
- `warnings`, `partial`, `durationMs`, `bounds`.

## Rules

- **Dedupe.** A model is one entry. A served model absorbs the same model's file on disk (same owner,
  same name, or same canonical name with matching quantisation); the entry keeps `source: local-runtime`
  and lists `alsoSeen`. Two Ollama tags of one blob are two entries with one `blobId`, counted once in
  `diskBytes`. The same model under two different runtimes shares a `duplicateGroup`.
- **Access.** Served now: `ready`. A file of Ollama/LM Studio/Jan/GPT4All whose runtime is installed but
  not running: `runtime-not-running`. A file nothing serves: `file-only-not-served` with the runtime that
  could run it. A hosted model: `ready` when its config holds a credential field or a local test passed,
  otherwise `needs-login` (sign-in cannot be seen from outside the app).
- **Fit.** Need = file size x 1.15 + 0.5 GB. `yes` if it fits in 92% of GPU memory, else `yes` (CPU, slower)
  if within 60% of RAM, `tight` up to 90% of RAM, else `no`. No size or no RAM reading: `unknown`.
- **Best for coding** (confidence stated per pick): chat models that run locally and fit; +30 coding name,
  +10 strong family, +1 per billion parameters up to 32, +10 tool calling (-5 if stated absent), +15 ready now,
  +5 for 32k+ context, -10 for 2-3 bit quantisation, -20 for a tight fit. High confidence needs size, tool
  support and a coding name.

## Limits

Defaults (all overridable in `InventoryOptions`): runtime timeout 1.5 s; whole scan 25 s (returns what it
has); 300 model files; folder depth 4; 40,000 folder entries visited. Skipped folders: `node_modules`, `.git`,
`Windows`, `Program Files*`, `ProgramData`, `AppData` (except the named app folders), recycle bin, virtualenvs.
GGUF files under 1 MB are ignored. Only the newest Hugging Face snapshot of a repo is read.

Known gaps: sign-in state of hosted apps is not visible without reading their auth stores (deliberately not
done); the Windows registry GPU probe can be blocked, leaving GPU name without VRAM; integrated GPUs share
RAM, so the RAM rule applies; `.harness/settings.json` custom providers are not read yet; no scan of other
drives beyond `C:\models` and `D:\models` (use `extraModelDirs`).

## Per-app support, Gateway targets and router candidates

Code: `inventory/apps.ts`, `inventory/gateway.ts`, `inventory/candidates.ts`; tests `tests/inventory-apps.test.ts`.

- `report.apps[]` (`AppProfile`): per installed app (and per app with a readable config file), its `providers`,
  `models` (each tagged `cli`, `cli-help`, `config` or `cache`, capped at 400 with `modelCount` the full count),
  `effortLevels` with `effortSource` (`cli-help` | `cache` | `config` | `documented`), defaults, and what was read.
  Sources: `opencode models`; `--help` (effort choices, model aliases); `~/.codex/models_cache.json` (per-model
  reasoning levels); Claude Code, Codex, Gemini, aider and OpenCode config files by field name. `documented`
  (Codex only) is a published list, used when nothing read named a level, and is not verified against the install.
- The only commands ever run: `<app> --help`, `<app> --version`, and `opencode models`, through an allow-list
  (`allowed()`). Nothing calls a model. No installed-app list given (`installedApps`) means nothing is run.
- `report.openclaw` (`GatewaySection`): Gateway agent targets from `GET /v1/models` via `OpenClawClient`. The key is
  absent unless the user enabled OpenClaw; an unreachable Gateway gives `reachable: false`, never an error.
- `GET /api/inventory/candidates`: router candidates (`app, state, via, tier, win, rest`) read from the router's
  resting list, the window scheduler, the model pool's tiers and the agent's real ways in, plus running local
  runtimes (`local_http`) and Gateway targets (`gateway`, not routable: no tier is stated). `wire` is the routable
  subset in `WireCandidate` shape for `openclaw/policy.ts`.
