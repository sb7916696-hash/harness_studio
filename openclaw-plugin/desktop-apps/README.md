# Desktop apps for OpenClaw

Lets an OpenClaw agent use the programs on this Windows computer through Harness-Studio, in the background:
no mouse movement, no window brought forward.

| Tool | What it does |
| --- | --- |
| `desktop_list` | Open windows, and the desktop AI apps that can be asked |
| `desktop_ask` | Asks a desktop AI app and returns its answer. Without `app`, the fastest ready one answers, and the next one if it fails. A recent chat is continued; `new_chat: true` starts another |
| `desktop_look` | A window's controls (`e1`, `e2`, …) and its text |
| `desktop_act` | Several steps on a window at once: click, type, clear, open, close, scroll, wait. Stops at the first problem and ends with a new look |
| `desktop_open` | Starts an installed program by its Start menu name, out of sight |

Nothing here is written for one particular app: windows are read and operated through Windows' own accessibility interface.

## Needs

- Harness-Studio running on this computer (`npm start`), with **Settings > Routing > Allow desktop control** on.
- The plugin in OpenClaw's configuration: its folder in `plugins.load.paths`, and `plugins.entries["desktop-apps"]` with
  `{ enabled: true, config: { port: 4747 } }`. `openclaw-config/openclaw.template.json5` already has both. `scripts/stack.mjs` never
  overwrites an existing configuration, so an older one needs these two entries added by hand.

The plugin reads the harness's access token from `~/.harness/data/api-token` for each call and talks to `127.0.0.1` only.

## Left to the user

Sending, buying, deleting, signing in, accepting terms and closing windows are refused, and so are terminals, browsers, system
settings, installers and password fields. The refusal says why, so the agent can ask the user.
