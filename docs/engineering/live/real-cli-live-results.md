# Real CLI live results (2026-11-25, work package E)

Class: real external app (real agent CLIs, real accounts as already configured on this machine, in-process through `Connections.connect(force)`; no harness server, no model started by me).
Script: `scripts/live/real-cli-live.ts <agentId> [--keep-env]` (inventory: `scripts/live/real-cli-inventory.ts`). Evidence per CLI: `docs/engineering/live/data/real-cli/<id>.json` (full `Connection`, every way tried with command, ms, error), `<id>.out.txt`, `<id>.acp.log` (raw ACP lines). `before/` holds results from before the fixes below.

Rules kept: the ladder proof is the one tiny real prompt (a throw-away harness sandbox; "create probe.txt containing ok"), one CLI at a time, no retry loops, API key/token variables stripped from the process (except Codex, whose own config names its provider), nothing signed in, nothing typed or stored, no browser opened, nothing under D:\recovery, D:\models, openclaw-main touched. OpenCode proofs limited to its `opencode/*-free` models. The ladder itself may try several ways (and 2 ACP samples) per CLI; a way that fails on login or payment stops the ladder.

## Per CLI

| CLI (version) | Way that answered / tried | Login state | Result | Time | Quota / cost signal | Status |
|---|---|---|---|---|---|---|
| OpenCode 1.19.5 | LOCAL-HTTP `serve` (tools off) failed 3x; CLI-ACP answered (opencode/deepseek-v4.1-flash-free) | signed in (free Zen) | right command, both ACP samples | 241 s proof (298 s wall) | serve way: "Free usage exceeded, subscribe to Go" on 3 free models; ACP still answered | connected (ACP) |
| Antigravity CLI agy 1.5.17 | CLI-ACP, model gemini-4-hydrogen | signed in (Google) | right command | 166 s | none | connected (ACP) |
| GitHub Copilot CLI 1.0.107 | ACP answered without a command ("Cannot write files"); CLI-HEADLESS (no read-only mode) answered | signed in | right command | ACP 19 s (fail), headless 16 s | none shown | connected (headless; agent may edit itself, needs direct file access) |
| Mistral Vibe `vibe` 3.1.0 (headless) | CLI-HEADLESS, prompt in a file (inline failed with a keyring notice only) | configured | right command | 25 s | none | connected (headless, acts itself) |
| Aider 0.86.2 | headless x2 failed (no model), then the endpoint-injection rung against the e2e agent's llama-server `http://127.0.0.1:8089/v1` (documented flag) | n/a (local) | answered, relay counter moved by 1 | 69 s | local, free | connected, `localModel: uses local model` (qwen3.5-4b) |
| Codex CLI 0.160.1 | CLI-HEADLESS read-only, JSON shape then text; endpoint rung | its config sends every prompt to OpenRouter `openrouter/free` (env key kept for this one) | model answered twice with prose ("sandbox is read-only, cannot write"), no `<tool_call>`; third try HTTP 429 | 220 s + 80 s + 18 s | OpenRouter 429 "exceeded retry limit" | rate-limited (OpenRouter free); also see remains |
| Goose 1.57.0 | CLI-ACP (claude-haiku-5-5) | provider configured | "Please add credits to your account" | 51 s | credit wall | needs-payment |
| Hermes Agent 0.23 | CLI-ACP | OpenRouter key without credits | HTTP 402 "never purchased credits" | 50 s | credit wall | needs-payment (after fix D-E1b; before: "no way found") |
| Qwen Code 0.27 | CLI-ACP + 5 headless | provider answers 404 "unavailable for free, paid version available" | no answer | 7-15 s | paid wall | needs-payment (after fix D-E2; before: "no way found") |
| Cline 3.0.75 | CLI-ACP | "cline requires re-authentication" | no answer | 31 s | none | needs-login (after fix D-E1; before: "no way found") |
| Gemini CLI 0.67 | CLI-ACP + 2 headless | no auth method in settings, no GEMINI_API_KEY (env keys stripped) | no answer | 11 s | none | needs-login |
| Auggie 0.37 | CLI-ACP | "run `auggie login`" | no answer | 15 s | none | needs-login |
| iFlow 0.5.19 | CLI-ACP | "Authentication required" | no answer | 5 s | none | needs-login |
| Claude Code 2.1.309 | CLI-HEADLESS (`--permission-mode plan`, JSON shape) | "Not logged in - Please run /login" | no answer | 6 s | none | needs-login |
| Mistral Vibe ACP `vibe-acp` 3.1.0 | CLI-ACP | configured | turn ended with only reasoning chunks, no message text ("empty answer over ACP") | 17 s | none | failed (see remains) |
| Freebuff 0.2.36 | 2 headless ways | n/a | `error: unknown option '--print'` | <1 s | none | failed: no usable headless mode |
| cursor-agent, amp, droid, crush, claude-code-acp, codex-acp | | | | | | not installed |

Ways exercised on real CLIs: ACP (OpenCode, agy, Copilot, Goose, Hermes, Qwen, Cline, Gemini, Auggie, iFlow, Vibe-ACP); headless text (Copilot, vibe, Codex, Qwen, Gemini, Claude Code); structured headless JSON (Codex `--output-schema`, Qwen and Claude Code `--json-schema`: all failed on account, model or sandbox, none reached a clean structured answer); LOCAL-HTTP (OpenCode `serve`, allowance used up). MCP-SERVER: no installed CLI offered an `mcp-server` way (none appears in any `tried` list): NOT TESTED on a real CLI. Endpoint injection: Aider PASS on the real llama-server (relay counter verified); Qwen tried while the endpoint was up ("not used", documented `--openai-base-url`); Codex attempt hit D-E4.

## Defects found and fixed (minimal edits, each file re-read just before editing)

- D-E1 `packages/server/src/acp.ts`: a JSON-RPC error's `data.details` was dropped, so Cline, Qwen and Hermes showed only "Internal error" and were reported "no way found". It is now appended. Cline now reports needs sign-in.
- D-E1b `router/acp-brain.ts`: on an ACP failure the text the agent printed before failing is appended to the error (Hermes sent "HTTP 402 Insufficient credits" as a message, then a bare error). Hermes now reports quota exhausted / needs-payment.
- D-E2 `router/availability.ts`: "unavailable for free" and "paid version is available" added to the billing strings (Qwen on a withdrawn OpenRouter free model). Qwen now reports a payment wall.
- D-E3 `router/cli-text.ts` envelope parser: an object `error` (`{"message":...}`, Qwen JSON output) was stringified to "[object Object]"; now its message.
- D-E4 `connectors/endpoint-injection.ts`: Codex's `-c, --config <key=value>` was treated as a config-file flag and handed the generated file (`Error parsing -c overrides: Invalid override (missing '=')`). A flag documented as `<key=value>` is no longer given a file. Not re-run against Codex (rate-limited). A real Codex injection needs `-c model_providers...=` overrides, which the generic deriver does not generate: OPEN.
- Verified after the fixes with real re-runs of Cline, Qwen, Hermes. Vitest (`connect`, `cli-connections`, `connectors-testbed`): 59 pass. One earlier combined run showed 2 failures (one in `connectors-testbed`, approval-flag case returned `needs-approval`) that did not repeat when re-run alone; another agent edits connectors concurrently, cause not isolated: re-check.

## What remains

- Owner action needed (reported and skipped): Claude Code login, Gemini auth, Auggie, iFlow, Cline login; credits for Goose, Hermes, Qwen; Codex's OpenRouter free tier is rate-limited.
- Codex: the proof prompt is answered with prose under `--sandbox read-only` ("cannot write"); the ladder counts that as a failed step. Needs a design decision (accept a prose refusal differently, or a different probe prompt).
- Mistral Vibe ACP: only reasoning chunks arrive, no message text; the ACP proof reads the message channel only. Not shown to be a connection defect.
- Freebuff: no headless flag; the ladder says "no way found" and does not offer interactive-only / PTY.
- Qwen's ladder spends two tries on `--json-schema <file>` (Qwen takes inline JSON): harmless, about 3 s each.
- MCP-SERVER way, structured-headless success path and Codex endpoint injection: NOT TESTED on real CLIs.
- The Aider local-endpoint pass depended on the e2e agent's llama-server being up at that moment (gone minutes later).
- No tsc, full suite or build was run.
