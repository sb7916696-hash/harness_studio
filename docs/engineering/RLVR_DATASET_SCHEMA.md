# RLVR dataset export: schema, splits, redaction, counts

Status 2026-11-25. Class label: **unit-tested on mock fixtures; run read-only (dry run) on the real data dir; no training, no server, no model.**
Code: `packages/server/src/session/rlvr-export.ts` (library), `scripts/rlvr/export_dataset.ts` (CLI), `GET /api/rlvr/export/report` (counts only),
`scripts/rlvr/build_toolcall_sft.py` (tool-call format rows), tests `packages/server/tests/rlvr-export.test.ts`.
Concept record: `docs/engineering/RLVR_MODEL_PROGRESS.md`. Readiness and compute: `docs/engineering/RLVR_TRAINING_READINESS.md`.

## 0. What the stores actually hold today (be honest before reading the rest)

A dry run on `~/.harness/data` on 2026-11-25 reported: 15 outcome rows (1 verified pass, 6 unverified passes, 8 infrastructure failures: quota and rate
limits), 7 tasks, **0 trajectories** (the recorder has not written any: `~/.harness/data/rlvr/` does not exist), and exactly **1 usable routing row**.
The export is therefore a *pipeline* that is ready and tested on mock fixtures; it is not a training set. Every manifest carries an `origin` label
(`real`, `mock` or `unlabelled`) and warnings that say this in words. Nothing in this repo should be described as "training data" until the manifest shows
thousands of verified rows.

## 1. Run it

```
npx tsx scripts/rlvr/export_dataset.ts --data-dir ~/.harness/data --origin real --dry-run          # counts report only
npx tsx scripts/rlvr/export_dataset.ts --data-dir ~/.harness/data --origin real --out D:\rlvr-data\2026-11-25
python scripts/rlvr/build_toolcall_sft.py --out D:\rlvr-data\2026-11-25                           # adds toolcall_sft.*.jsonl (template rows)
python scripts/live/model_eval_extend.py leak-check D:\rlvr-data\2026-11-25                        # must print "no held-out evaluation item appears..."
```

Options: `--salt` (changes the split; keep it fixed to reproduce a dataset), `--dev` / `--heldout` fractions (default 0.1 each), `--include-infra`
(keep quota/auth/busy/network/timeout failures in reward rows; default off), `--min-margin` (preference pairs, default 0.2), `--eval-set FILE` (repeatable;
default `scripts/live/eval_set.json` and `eval_set_extra.json`). The command is read-only on the data dir and refuses an output directory inside a git
repository (rows contain redacted prompts). The route `GET /api/rlvr/export/report?salt=&devFraction=&heldoutFraction=` returns the same counts report
without any row text.

## 2. Files and row kinds

Output directory: `<kind>.<split>.jsonl` (only non-empty files are written) and `manifest.json`. One JSON object per line, UTF-8, `\n` line ends,
rows sorted by `id`, so the bytes are reproducible. Every row has: `schema` ("rlvr-export/1"), `kind`, `id`, `split` (train | dev | heldout), `group`
(opaque hash of the leak-free group), `source` (`trajectory` or `task_state`), `request` (the redacted prompt).

| kind | one row is | extra fields | use |
|---|---|---|---|
| `routing_sft` | a chat-format prompt/response pair: the request and the routing decision the harness **verified** | `messages` (system, user, assistant; assistant content is JSON `{"intent","level","app"}`), `label` (intent, level, app, model), `verified` (true), `reward` | supervised fine-tuning of a router. Verified passes only, guard clear, train/dev/heldout split by group |
| `reward` | one attempt with its verifiable reward | `prompt_messages`, `response` (decision JSON), `reward` (0 when the guard tripped), `components` (outcome, tool, schema, routing, latency, quota, fallback, repair), `verdict`, `verified`, `guard_tripped`, `guard_reasons`, `error_class`, `infra_failure`, `advantage` (mean-centred reward within the prompt group, null for a single attempt) | RLVR / GRPO-style training and reward analysis; includes failures. Infrastructure failures are left out unless `--include-infra` |
| `preference` | a chosen/rejected pair for the same prompt | `prompt_messages`, `chosen`, `rejected` (decision JSON), `chosen_reward`, `rejected_reward`, `margin` (at least `--min-margin`), `rejected_verdict`, `rejected_error_class` | DPO / reward-model data. Chosen is a harness-verified pass; rejected is a different decision with clearly lower reward; guard-tripped samples never appear |
| `toolcall_sft` | a well-formed `decision_evaluate` tool call (nested schema) | `messages` (assistant has `tool_calls`), `origin` = `synthetic-template` | teaches tool-call FORMAT. Built by `build_toolcall_sft.py` from the evaluation DEV items by template and checked with `jsonschema`; it is not a log of any model, and it teaches format, not judgement |

Why `toolcall_sft` is not built from the real records: a stored trajectory action keeps a name and a short summary, never the arguments, so real tool-call
formatting data does not exist yet. If the owner wants real ones, the recorder (`session/rlvr-hook.ts`) has to store the validated arguments (redacted)
of each call; that is a recorder change, not an export change.

What the label means: the routing label is "the decision that was taken and then passed verification". It is a weak label: it does not say the app was the
*cheapest* that would have passed, and a different app might also have passed. The `reward` and `preference` rows carry the contrast that fixes this once
several attempts at one prompt exist. Intent comes from `classifyIntent` (a keyword classifier in `outcomes/intent.ts`), not from a human.

Prompt text: a trajectory stores only a hash unless the recorder opens with `storePrompts`; the exporter takes the text from the trajectory when present,
else from the matching `TaskRecord.request`. An episode with no text is dropped and counted (`no-request-text`).

## 3. Splits (deterministic, no leakage)

1. Rows are grouped by **connected component of (task id, prompt hash)**: two attempts of one task, or two tasks with the same prompt, are one group.
2. The group's root (the smallest member string) is hashed with the salt: `u = sha256(salt | root)[0:8] / 2^32`; `u < heldoutFraction` gives held-out,
   `u < heldoutFraction + devFraction` gives dev, else train. The whole group lands in one split, so no task id and no identical prompt crosses a split.
3. A trajectory recorded with `split: "heldout"` forces its whole group into held-out.
4. Any episode whose request equals or nearly equals (word Jaccard >= 0.85) a **held-out evaluation item** (`eval_set.json` heldout, `eval_set_extra.json`
   heldout) is dropped and counted (`matches-held-out-eval-request`), so the evaluation set can never leak into training even by accident.
5. `heldout.*` files are evaluation-only. `model_eval_extend.py leak-check DIR` re-verifies point 4 on the written files (it skips `*.heldout.*`).

The split is stable for a fixed salt: adding new rows never moves an old group, because a group's bucket depends only on its root. (A merge that joins two
old groups through a new shared prompt can move the smaller one; the manifest `datasetId` changes whenever any file changes.)

## 4. Redaction (on export, on top of the recorder's own)

Every string that goes into a row passes: the vault redactor (known secrets and token shapes), the inventory secret-shape scrubber, then these rules, each
counted in `manifest.redaction`: private key blocks, AWS keys, `api_key=...` / `password: ...` style assignments, e-mail addresses (`<EMAIL>`), home paths
(`C:\Users\name`, `/home/name` -> `<HOME>`), other absolute Windows and Unix paths (`<PATH>/basename`), IPv4 addresses (`<IP>`), and long mixed
letter-digit tokens of 32+ characters (`<TOKEN>`). Relative paths such as `src/auth/login.ts`, URLs and ordinary prose are left alone. Task ids, session ids
and attempt ids are not exported (only the opaque `group` hash). Redaction is regex-based and therefore best-effort: read a random sample of rows before
sharing a dataset outside this machine, and never commit it (the writer refuses a git checkout).

## 5. manifest.json (the counts report)

`schema`, `datasetId` (hash of the options and every file hash, independent of the timestamp, so the same data and options give the same id), `generatedAt`,
`origin`, `options`, `source` (outcomes / tasks / trajectories read), `ledger` (verified pass, unverified pass, model failures, infrastructure failures),
`episodes` (total, from trajectories, from tasks, with text, verified pass, guard tripped, infrastructure), `groups` per split, `rows` per kind and split,
`dropped` (reasons: `no-request-text`, `not-a-verified-pass`, `guard-tripped`, `infrastructure-failure`, `duplicate-row`, `no-preference-pair`,
`matches-held-out-eval-request`), `redaction`, `files` (name, rows, sha256 of the bytes), and `warnings`.

Task-derived rows: a task with a harness-verified final pass and **no trajectory** yields one `routing_sft` row (`source: "task_state"`, last COMPLETED
non-router attempt, level from the task's complexity). It has no reward record, so it appears in no `reward` or `preference` rows.

## 6. Versioning rules

`rlvr-export/1` is the schema id. Adding a field is allowed within version 1; renaming or removing one, or changing the meaning of a label, is a new id
(`rlvr-export/2`) and an old dataset must be re-exported, not edited. A trained model records the `datasetId` it was trained on. Keep the salt, the
`datasetId` and the evaluation-set fingerprint (`model_eval_items.fingerprint`) together in the training run's notes.

## 7. Known limits

- Mock fixtures (tests) prove the logic, not the data quality. The real store is nearly empty.
- The intent label is a keyword classifier; the level in a trajectory is the router's own rating, not a verified difficulty.
- No reward row exists for task-derived episodes; no preference pair exists until the same prompt has at least two attempts with different decisions.
- Group splitting uses the prompt hash, so two different prompts that mean the same thing can still straddle splits; near-duplicate prompts are only
  caught against the evaluation set, not within the training data.
