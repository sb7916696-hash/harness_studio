# Existing model and router report (VCI BRAIN, Phase 0)

Audited 2026-11-12 at commit `9d8425b`. Describes what decides things today, because VCI BRAIN would
replace or assist exactly these decisions, and its results must be compared with them.

## 1. Models today

- **Providers** (`packages/providers`): Anthropic, OpenAI, Gemini, OpenRouter, Z.ai, Ollama, plus
  custom OpenAI-compatible profiles. A provider is live once its key is in the vault; its real
  model list is then read from the service. The bundled catalog holds Anthropic models only.
- **CLI agents as models**: installed agents (Codex, Copilot, agy, Claude Code, OpenCode, ...) reached
  through the connection ladder (ACP, OpenCode server, MCP server, one-shot command, hidden terminal).
- **Local models**: only through a server (Ollama, LM Studio, llama.cpp). **There is no in-process
  model loading** and no tokenizer, ONNX, GGUF or PyTorch code in any Node package. VCI BRAIN would be the
  first model Harness-Studio itself has to host, so a local inference service is new work, not a swap.

## 2. Today's decisions, and how each is made

| Decision | Code | Method | Learned? |
|---|---|---|---|
| Is this small talk? | `router/rate.ts` `isConversation` | word and shape rules | no |
| Easy, medium or hard | `rate.ts` `ratePrompt` | regex scores (hard words +3, medium +1.5, easy -1.5, 3+ files +2, stack trace +1, length) | no |
| What kind of task | `router/brief.ts` `taskKind` | keyword rules | no |
| Which model and agent | `router/models.ts` `rank` | `FIT[level][tier]` + 20 for direct models, -25 under 7B, -4 per recent use, +10 for the proved model; tier from the model's name (`tierOf`) | no |
| Connection method | `router/connect.ts` ladder | tries ACP, then OpenCode server, MCP server, one-shot, terminal; **proves each with a real task** | proof is measured |
| Is it available | `router/availability.ts` | HTTP status, structured kind, reset headers | no |
| Split, defer, refuse | not decided anywhere as a labelled decision | a failed model rests and the next one takes the step; limits stop the task | no |
| Prompt for the agent | `brief.ts` `taskBrief` + `cli-text.ts` `textModePrompt` | **versioned-style templates filled from the user's words** | no |

Two consequences for the prompt's plan:

1. **The prompt template design (prompt §13) already exists in spirit**: deterministic templates, no model
   writing long instructions. VCI BRAIN would fill fields in them, not replace them.
2. **There is no labelled ground truth for "the right decision"**: the ranker is hand-scored, and `tier`
   comes from model names. That is the weakest part of today's router, and it is the part a learned
   controller could improve, but it also means the benchmark labels must be built, not found.

## 3. State that is real at runtime (and must never be baked into the model)

Connection state and the proved way per agent (`Connections`), availability and reset time with its
basis (`Unavailable`), models and access per agent (`ModelPool`), limits and tokens used today, the
reasons a model was left out (`describeRejections`). These change every minute, so VCI BRAIN receives
them in each request. This matches the prompt's own rule (§11).

## 4. Hard boundaries that already exist and must stay

- The router decides *which brain*; Harness-Studio runs every tool through permissions and checkpoints.
- Paid use is off unless the user turns it on; token limits stop a task before the next call.
- A request too large for one model never rests it; billing, sign-in and quota are different states.
- A connection counts only after a real task succeeded; "found" is never "connected".

VCI BRAIN's output is therefore a **recommendation** feeding `rank()`/`ratePrompt`, validated against
the candidate list the deterministic layer built; it cannot add a candidate, spend, or bypass a limit.

## 5. What can be measured today for a baseline

The invocation ledger (`GET /api/invocations`) records every routed call with timing and reported
tokens; `Router.decisions` records which candidates were tried and the outcome. There is **no stored
set of correct routing decisions**, so the "deterministic router without VCI" baseline (mandatory
comparison 1) can be measured only on scenarios generated with known answers, which is the plan's
dataset work, not existing data.
