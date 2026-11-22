# VCI control format

What the VCI model reads and writes. The model **recommends**; deterministic UNIVERSAL-HARNESS code keeps quota, permissions,
eligibility and execution, and validates every reply against the JSON Schemas below before anything acts on it.

## 1. Sequence

```
<bos><|system|>vci1 {task}<|request|>{text}<|candidates|>{list}<|state|>{limits, previous}<|decision|>{reply json}<|end|><eos>
```

- `{task}` is one of `route`, `error`, `brief`. `vci1` is the format version.
- Loss is taken only on the tokens after `<|decision|>` (prompt positions are masked with -100).
- Anything untrusted (the user's request, a provider's error text) goes through `encode_untrusted`: protocol markers inside it are
  encoded as ordinary text, so a request cannot forge `<|decision|>` or `<|system|>` (tested).
- Labels on the wire are lowercase snake_case (`quota_exhausted`, `cli_acp`), chosen because the tokenizer measured them cheaper.

## 2. Tasks and replies

| Task | Reply (compact JSON, schema file in `vci_brain/integration/schemas/`) | Covers (from the master prompt) |
|---|---|---|
| `route` | `kind, intent, level, needs, decision, ranking[≤3 of {app,via}], reason` | intent, application selection and ranking, execute/split/defer/reroute/refuse/needs_information, refusal and abstention, non-coding detection |
| `error` | `kind, class, action, wait` (`known` / `assumed` / `none`) | error interpretation |
| `brief` | `kind, template, files, constraints, verify` (extractive; only what the request states) | structured prompt fields |

Sparse fields: false/empty values are omitted on the wire and restored by the parser, so replies stay short.
`validate_output` additionally enforces what a schema cannot: a ranking may only contain candidates that were offered, each with
its own transport (`via`).

## 3. Context length: 512 is enough

Measured on the built dataset (tokenizer v0): maximum 459 tokens (train), 428 (test), 457 (security); p99 about 375. With at most
**8 candidates** per request, every example fits in 512. Deterministic code pre-filters and caps the candidate list at 8 before
calling the model (the catalog has about 109 applications; a model never sees them all).

## 4. Reference policy

`vci_brain/scenario/oracle.py`. Precedence: refusal intent > duplicate task > unclear request > conversation > eligibility.
Nothing usable: `defer` (`all_resting`) if something is only resting, else `refuse` (`no_connected_application`). `reroute` if the
previous application is no longer usable. `split` only when the task is hard and no usable candidate is strong. Otherwise `execute`.

Honest limit: for `route`, applying these rules is already perfect in plain code. The model's value has to be shown on what rules
do not do: reading the natural-language request (intent, level, ambiguity, refusal, injected instructions). Evaluation reports
those parts separately.
