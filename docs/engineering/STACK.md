# The stack: OpenClaw Gateway + harness

One command starts the routing brain (an OpenClaw Gateway running the `vci-router` plugin) and the harness, and
connects the two. Nothing here stores a secret in the repo.

## Commands

```
npm run stack                       # sync plugin, config, Gateway, wait for the brain, harness, configure it
npm run stack:status                # ports, pids, health, brain ready, the harness's OpenClaw status
npm run stack:stop                  # stops only what the stack started
npm run stack -- --no-harness       # Gateway only
npm run stack -- --isolated <dir>   # harness with its own home/data/PATH inside <dir> (tests)
npm run stack -- --dry-run          # print the plan, change nothing
```

`stack` is safe to repeat: a Gateway already answering `/health` on 18890 is reused, as is a harness already on its
port. `stack:stop` only kills pids recorded in `.openclaw-harness-state/stack.pids.json` (and only if the process
command line still matches); a Gateway or harness started by hand is left alone.

## What `stack` does, in order

1. Token: creates `.openclaw-harness-state/.gateway-token` (random, git-ignored) if missing. Never printed.
2. Plugin: `scripts/openclaw/sync-plugin.mjs` copies `openclaw-plugin/vci-router/` into the OpenClaw checkout's
   `extensions/vci-router` and compares hashes of both sides.
3. Config: generates `.openclaw-harness-state/openclaw.json` from `openclaw-config/openclaw.template.json5` only if it
   does not exist (an edited file is never overwritten; the script says which it did).
4. Gateway: `node openclaw.mjs gateway run --port 18890 --bind loopback --auth token` from the checkout, with
   `OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`, `OPENCLAW_GATEWAY_TOKEN` set, detached, output in
   `gateway.out.log` / `gateway.err.log`.
5. Wait: `/health`, then `decision_evaluate` for agent `brain` until it returns `status: ok` (backoff, up to 3 minutes,
   progress printed). For about a minute after start the Gateway answers HTTP 400 `Agent brain has not completed
   startup inspection`, and `unavailable / not-configured` while the plugin loads; both mean "keep waiting".
6. Harness: `packages/server/dist/start.js` (built if missing), no browser is opened.
7. Configure: `PUT /api/openclaw` (enabled, useBrain, `http://127.0.0.1:18890`, agent `brain`, 30000 ms, token from the
   file into the harness vault), then `POST /api/openclaw/check` (no body, no JSON content-type).

## Ports

| What | Port |
| --- | --- |
| OpenClaw Gateway | 18890 (loopback only) |
| Harness | `HARNESS_PORT`, default 4747 |

Other environment: `OPENCLAW_DIR` (checkout; default `C:/REA-ClaudeCode/openclaw-main/openclaw-main`),
`VCI_CHECKPOINT` (checkpoint folder used when the config is first generated).

## Files

| File | Purpose |
| --- | --- |
| `openclaw-plugin/vci-router/` | Source of truth of the plugin (never `node_modules`) |
| `scripts/openclaw/sync-plugin.mjs` | `node scripts/openclaw/sync-plugin.mjs [openclaw-dir]` |
| `openclaw-config/openclaw.template.json5` | Config template; placeholders `{{OPENCLAW_DIR}}`, `{{HARNESS_DIR}}`, `{{STATE_DIR}}`, `{{CHECKPOINT}}` |
| `.openclaw-harness-state/` (git-ignored) | token, `openclaw.json`, logs, `stack.pids.json`, Gateway state |
| `scripts/stack.mjs` | the script |

## The pnpm-lock.yaml importer entry

The OpenClaw checkout is a pnpm workspace; the plugin needs one importer entry in the checkout's `pnpm-lock.yaml`
(importers are alphabetical, so it goes directly before `extensions/venice:`):

```yaml
  extensions/vci-router:
    dependencies:
      typebox:
        specifier: 1.4.3
        version: 1.4.3
    devDependencies:
      '@openclaw/plugin-sdk':
        specifier: workspace:*
        version: link:../../packages/plugin-sdk
```

`sync-plugin.mjs` warns when the lock file lacks it. After adding it, `pnpm install` in the checkout links
`node_modules` for the plugin (that folder is kept by the sync).

## If the Gateway is slow

- Cold start is slow on purpose: about 60 s until `/health`, then up to about a minute until the brain agent finishes
  startup inspection and the plugin loads the model (observed: healthy after 59 s, brain ready 67 s later). `stack` waits up
  to 3 minutes for each and prints progress.
- The harness copes by itself: its warm-up polls with backoff for up to 3 minutes and `/api/openclaw` shows warm-up
  `starting` (not `failed`). A prompt routed meanwhile uses the rule router at once, with a note that the brain is still
  starting; it never waits.
- Still not ready: read `.openclaw-harness-state/gateway.err.log`, check `python` is on PATH for the Gateway, check the
  checkpoint path in `openclaw.json`, and run `npm run stack:status`.

## Swap the model

Edit only `plugins.entries.vci-router.config.backend` and `.model` in `.openclaw-harness-state/openclaw.json` (and in the
template for new installs), then `npm run stack:stop` and `npm run stack`. Backend `vci` loads a trained checkpoint in
10-17 s; a heavier backend such as `hf-llm` can take minutes to load and will not answer inside the 30 s request cap.
