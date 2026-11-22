# Tokenizer report (VCI BRAIN, Phase 4)

Written 2026-11-13. Raw results: `vci_brain/tokenizer/reports/tokenizer_comparison.json` (the corrected run) and
`tokenizer_comparison_run1_skewed_sample.json` (the first run, kept for the record, see section 6).
The chosen tokenizer is committed at `vci_brain/tokenizer/vocabulary/v0/` and is **provisional** (section 7).

## 1. Result

**Byte-level BPE, 8,192 tokens, version v0.** SHA-256 of `tokenizer.json` begins `e86e4e4c1f29851f`; a unit test pins it,
so any change to the file fails the tests and has to become a new version. Retraining from the same data reproduces the
same hash (checked).

It was chosen by a rule written before any result existed (`vci_brain/tokenizer/compare.py`):

1. score = weighted mean of tokens per 1,000 characters (lower is better): technical text 50%, prose 25%, conversational 25%;
2. the algorithm with the lower score at each vocabulary size;
3. the smallest size whose next-larger size improves the score by less than 8%.

## 2. The comparison

Training sample: 37,721 documents, 101.7M characters from the cleaned **train** split, drawn to the intended source mix
(every source within rounding), plus 4,000 synthetic documents of the control format built from the real catalog
identifiers (`protocol_seed.py`, 1.7M characters). Evaluated on 1,512 held-out documents (validation split of the same
sources; the router and format sets are described in section 3).

| Vocabulary | BPE score | Unigram score | Unigram worse by | Embedding share of vci-s (16M) | BPE training | Unigram training |
|---|---|---|---|---|---|---|
| 8,192 | **324.07** | 364.15 | 12.4% | 15.1% | 41 s | 364 s |
| 16,384 | 301.05 | 343.79 | 14.2% | 26.2% | 45 s | 506 s |
| 32,768 | 285.52 | 329.98 | 15.6% | 41.5% | 38 s | 795 s |

- BPE wins at every size, so BPE it is. Both algorithms run over byte-level pieces, so neither can ever produce an unknown token.
- Gain from 8,192 to 16,384: **7.1%** (below the 8% threshold: stop at 8,192). From 16,384 to 32,768: 5.2%.
- The decision is **borderline** (7.1% against an 8% line). A different threshold would pick 16,384. The cost of the choice: about 7%
  more tokens for the same text than 16,384 would give. The benefit: the embedding table is 15% of vci-s instead of 26%, which is the
  point of the MobileLLM finding that embeddings are a large share of a small model.

## 3. What it costs on real inputs (BPE 8,192)

Tokens per 1,000 characters on held-out text, by category (lower is better):

| Category | Tokens / 1k chars | | Category | Tokens / 1k chars |
|---|---|---|---|---|
| Control-format JSON (synthetic) | 315 | | Prose (Wikipedia, books, textbooks) | 297 |
| Real router records (this machine) | 406 | | Q&A (Stack Exchange) | 294 |
| Code (Stack-Edu) | 326 | | Chat (Ubuntu IRC) | 376 |
| Documentation | 306 | | GitHub threads | 308 |

- Plain English runs near 5.9 characters per token on a repeated test sentence (flattering) and Python near 2.5 (tested as regression guards).
- Held-out sets: the chat set has only 21 documents (few IRC logs fall in the 1% validation split), so its figure is the least reliable.

**Real data from this machine** (only counts were kept, never text):

- The user's own recent requests: only **30** were available in the session database, so this is small. Per request: p50 24 tokens, p95 38, max 88.
- The router's whole raw connection report (every agent with all its attempts): 19,854 characters = **7,122 tokens**. It does not fit a
  512-token context, so the model must be fed a compact candidate list, not the raw report.
- Individual connection and model-pool records: p50 203 tokens, p95 359, max 1,213.
- Control-format texts in the compact form (2 to 5 candidates, synthetic): p50 86, p95 315, **max 393** tokens. An input at the top of that range
  plus the model's decision may not fit 512. The context length is therefore **not decided**; it will be set from the real input and output
  lengths once the control format is final (the current plan value of 512 may be too small).
- Speed: encoding the control-format texts takes p50 0.24 ms and p95 1.28 ms each, single-threaded.
- Poorly represented content: 15% of the tokens of control-format text are single bytes or single characters (13% at 16,384; 12% at 32,768).

## 4. A finding that changes the output format: label case

Decision and error labels written in UPPER CASE are poorly tokenised, because capitalised words are rare in training text:
`QUOTA_EXHAUSTED` costs **9** tokens, `BILLING_REQUIRED` 10, `CAPABILITY_MISMATCH` 11, `EXECUTE` 4. In lowercase snake_case the same 13 labels cost
38 tokens in total instead of 71 (`execute` is 1 token, `quota_exhausted` 5), and field names such as `application_ranking` and
`connection_method` are 3.

**Decision:** the control format's wire labels are lowercase snake_case. Deterministic code maps them to the router's constants
(`execute` to `EXECUTE`, `quota_exhausted` to `QUOTA_EXHAUSTED`). This costs nothing and needs no retraining; a test pins the measured costs.
It also means the provisional seed, which still contains the upper-case forms, should be regenerated with lowercase labels when the
tokenizer moves to v1 (section 7).

## 5. Safety properties (tested)

- Any text round-trips exactly (500+ random cases: Unicode, emoji, control bytes, CRLF, long runs of spaces); `<unk>` is never produced.
- Special tokens keep fixed ids 0 to 30 whatever the vocabulary: pad 0, bos 1, eos 2, unk 3, six protocol markers, five placeholders
  (`<EMAIL> <IP> <MAC> <SECRET> <BLOB>`, each a single token) and sixteen reserved ids so a marker can be added without retraining.
- **Prompt-injection guard:** `encode_untrusted` defuses the control tokens in text written by a user, a repository, an application or a tool.
  A user who types `<|decision|>` or `<|end|>` gets ordinary characters, not the protocol marker (tested). Anything untrusted must go through
  it; `encode` is for this system's own text.
- Tamper check: `VCITokenizer` refuses a `tokenizer.json` whose hash does not match `tokenizer_meta.json` (tested).

## 6. What went wrong along the way

- **First run's sample was skewed.** My sampler drew documents with a probability computed from uncapped sizes, so sources of long documents
  were under-sampled: Project Gutenberg got 0.2% of the characters instead of 4% (three books), IRC 3.1% instead of 7%, Stack Exchange and
  GitHub too much; the whole sample was 32.4M characters instead of 40M. The decision was the same, but its evidence did not follow its stated
  mix. I fixed the sampler (rescaled by the real yield per round, tests added), kept the first report, and reran at 100M characters; the
  mix is now exact. Scores moved by under 1% and the decision did not change.
- Two background runs were reported as failed (exit code 4) with no output; both were killed from outside (a tool-server reconnect), not by an
  error in the code. Both were rerun and finished.

## 7. Limits and what is provisional

- **v0 is provisional.** It was trained before the scenario generator exists, with a synthetic seed built from catalog identifiers and the
  current draft of the format (about 1.7% of the training text). No model has been trained on it yet, so replacing it costs nothing; once a
  model is trained on a tokenizer, changing it means retraining.
- The held-out text comes from the same sources as the training text (their validation split). It measures compression on this distribution,
  not on text from elsewhere.
- Only 30 real user requests and one real router report were available, so the numbers for real inputs are indicative.
- The training sample is a 2.2% slice of the 4.5 G characters; a larger sample would change vocabulary details slightly.
- Compression is not the same as model quality. It affects speed (tokens per request) and how much each parameter has to learn, but the
  model's accuracy will only be known from its evaluation.
