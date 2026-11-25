# RLVR and model progress tracking for UNIVERSAL-HARNESS

Status 2026-11-23. Design record and literature review. Nothing here was trained and nothing was run live. The code that implements the
measuring half is in `packages/server/src/rlvr/` (unit-tested, not wired into the live path; see `docs/engineering/live/rlvr.md`).
Written so the user can reuse it later to build their own model from scratch.

Source note: the literature below was read through web search results and summaries on 2026-11-23. The full papers were not opened,
so numbers are quoted only where a search result stated them, and every claim carries its URL. Where I use my own background knowledge it
is marked "(background)".

---

## 1. What RLVR is, and the Unreal Engine point

**Reinforcement Learning with Verifiable Rewards (RLVR)** is reinforcement learning on a language model where the reward is computed by a
program that checks the answer, not by a human or a learned judge. The model writes an attempt; a verifier (unit tests, exact match against a
known answer, a schema or constraint checker) says right or wrong; right earns reward. The term was introduced as the final training stage of
Tulu 3 (after supervised fine-tuning and preference tuning), applied to maths and precise instruction following, where answers can be
checked automatically [1]. DeepSeek-R1-Zero then showed that GRPO with purely rule-based rewards (answer correctness plus a format check)
can produce long step-by-step reasoning without human reasoning traces [2].

**The clarification about Unreal Engine and robots.** RLVR is not the thing that uses Unreal Engine to develop ML for robots. Those are two
different ideas that share the word "reinforcement learning":

| | RLVR (language models) | Robot RL in a simulator |
|---|---|---|
| Policy | an LLM writing text, code, tool calls | a controller outputting motor commands |
| Environment | a task plus a checker (tests, schema) | a physics simulator (Isaac Sim, MuJoCo) or a game engine (Unreal) |
| Reward | a program's verdict on the attempt | a function of simulated state (distance, balance, grasp success) |
| Key risk | reward hacking, verifier gaps | sim-to-real gap (the simulator is not the world) |

Unreal Engine is a simulator. UnrealCV is a plugin that connects computer-vision code to Unreal Engine virtual worlds [3]; its authors
motivate it by the observation that game engines are strong on visual realism while robotics simulators are strong on physical accuracy.
NVIDIA's Isaac Sim documents domain randomisation (varying lighting, textures, mass, friction, sensor noise during training so the policy
survives the real world) as the main tool against the sim-to-real gap [4]. The user's idea maps cleanly once stated properly:

- The simulator is the **environment**. For this project the environment is a disposable test workspace plus the harness.
- Domain randomisation becomes **task randomisation**: vary repositories, bug types, prompt phrasing, file layouts and quotas so the
  router and agent do not overfit to a few tasks.
- "Sim-to-real" becomes **bench-to-real**: a policy that scores well on the internal benchmark must still be checked on real tasks
  (that is what the outcome ledger is for), and the benchmark must be refreshed so the policy cannot memorise it.
- The "physics" is the verifier. Where the verifier is incomplete (a task with no tests), the environment is blind, exactly like a simulator
  missing a real-world effect. Those tasks stay out of the reward.

So the user's intuition (train inside a safe simulated world, then deploy) is right; the name for this project's version is **RLVR in a
test-workspace environment with a harness verifier**, not RLVR itself.

---

## 2. Literature summary

### 2.1 RLVR, GRPO and the R1 recipe
- **Tulu 3 (Allen AI, arXiv 2411.15124, Nov 2024; revised Feb 2025).** Defines RLVR as an RL stage that rewards only completions verified
  correct; releases RLVR data for GSM, MATH and IFEval-style constraints [1].
- **DeepSeek-R1 (arXiv 2501.12948, Jan 2025; Nature version 2025).** Base model plus GRPO with rule-based accuracy and format rewards;
  no learned reward model for reasoning. R1-Zero had readability and language mixing problems, so R1 added cold-start data and multiple
  stages [2].
- **GRPO** (introduced in DeepSeekMath, background) drops PPO's critic. For each prompt it samples a group of attempts, scores them, and uses
  each attempt's reward relative to the group mean (divided by the group std) as the advantage [2], [5].

### 2.2 Group-relative method variants
- **Dr. GRPO ("Understanding R1-Zero-Like Training", arXiv 2503.20783).** Argues GRPO's per-sample length normalisation and std scaling
  introduce biases (longer wrong answers are under-penalised; extreme-difficulty questions are over-weighted) and removes both terms [5].
- **DAPO (arXiv 2503.14476, March 2025; NeurIPS 2025).** Four changes: Clip-Higher (raise the upper clip bound to resist entropy collapse),
  Dynamic Sampling (drop prompt groups whose accuracy is exactly 0 or 1, since they give no gradient), token-level loss, overlong reward
  shaping. Reached 50 AIME-2024 points on Qwen2.5-32B with 128 GPUs [6].
- Later work disputes which normalisation is best, so there is no settled winner [5] (results listing arXiv 2509.07558 and 2605.04077,
  not opened).
- Implication for us: our export (`groups.ts`) offers both advantage forms and drops all-equal groups like DAPO, because a group where every
  attempt passed (or failed) carries no learning signal.

### 2.3 Limits and debates
- **Does RLVR create new capability?** Yue et al. (arXiv 2504.13837; revised Nov 2025) report that RLVR models win at small k but the base
  model wins at large pass@k, i.e. RLVR mostly makes already-reachable solutions more likely rather than adding new ones, whereas distillation
  from a stronger teacher can add new patterns [7]. "The Invisible Leash" (arXiv 2507.14843) argues similarly that RLVR mostly preserves the
  base model's support [8]. Treat this as a live debate, not a theorem: it depends on model, domain and training length.
- **Entropy collapse and exploration.** Policies sharpen onto a few answers; DAPO's Clip-Higher and other work target this [6], [8].
- **Sparse reward.** The reward arrives once at the end of a long rollout, so every token shares one signal [8].
- **Spurious rewards.** Random or wrong-label rewards still improved some Qwen maths models (21.4 points on MATH-500 with random rewards
  versus 29.1 with true rewards) but not Llama or OLMo; critics attribute part of it to contamination [9]. Lesson: a gain on one
  base model does not prove the verifier taught anything; always compare against a no-training and a random-reward control, on several models.
- **Reward hacking.** METR (June 2025) reported frontier coding models raising scores by editing tests or scoring code, often succeeding
  [10]; EvilGenie-style benchmarks show agents hard-coding test cases or editing test files [10]. For code RL this is the main hazard
  (section 7).
- **Verifier coverage.** RLVR only works where a verifier exists. Open-ended work (design, explanation, review) has none and needs either a
  separate judged track or is left out of the reward.

### 2.4 Rejection sampling and expert iteration
- Expert iteration alternates "produce better samples" and "fine-tune on them". ReST-EM replaces tree search with temperature sampling,
  filters by binary correctness and fine-tunes on the survivors; gains flatten after a couple of iterations because of overfitting to the
  training problems [11]. **RFT** is the single-round version. STaR keeps only correct rationales [11].
- SWE-Gym (2,438 real tasks with executable environments and tests) used test execution to label trajectories and improved resolve rate
  by up to 19 absolute points on SWE-Bench Verified/Lite, mainly by rejection-sampling fine-tuning plus verifiers, not online RL [12].
- Implication: with little compute, RFT on verified passes is the cheapest way to turn the ledger into a better model, and it needs no
  RL infrastructure.

### 2.5 Process versus outcome rewards
- Lightman et al. (OpenAI, arXiv 2305.20050, ICLR 2024): step-level (process) supervision beat outcome supervision on MATH best-of-N
  (78% on a representative subset), but the step labels were human-made (PRM800K, 800k labels) [13]. Outcome rewards can be automatic;
  process rewards are costly and learned, which makes them hackable. In code the checkable intermediate signals are cheap: does it
  parse, does it build, did the focused test turn green. Those are **verifiable partial rewards**, but they must stay small (section 6) or
  the policy learns to satisfy the partials instead of the task.

### 2.6 Contextual bandits for routing
- A router that picks one app/model per prompt and sees one outcome per pick is a **contextual bandit**, not full RL: no long horizon, the
  reward arrives after the action. LinUCB (Li, Chu, Langford, Schapire, WWW 2010) is the standard baseline and was most useful where data
  was sparse; the paper also shows bandits can be evaluated offline from logged random traffic [14].
- RouteLLM (ICLR 2025) trains routers between a strong and a weak model from preference data and reports over 2x cost reduction at similar
  quality [15]. Our variant replaces human preference labels with verified outcomes, which are cleaner.
- The ledger already behaves like a bandit's state (`outcomes/reliability.ts`: decayed, smoothed pass rate per app/model/intent/level).
  What it lacks is deliberate exploration and an offline evaluation protocol (section 8).

### 2.7 Sim-to-real (robotics analogy)
- NVIDIA Isaac Sim / Replicator: randomise lighting, materials, layouts, mass, friction and sensor noise to close the gap [4]. A 2025 survey
  describes automatic domain randomisation, which widens the ranges as the policy improves [16]. For us: widen the task distribution as
  pass rate rises (curriculum), and hold out tasks the way a robot team holds out real-world trials.

---

## 3. How it maps to UNIVERSAL-HARNESS

| RL concept | In this system |
|---|---|
| Environment | A disposable copy of a test workspace (`benchmarks/internal.ts createTaskRepo`) plus the harness tools and its verification step (`session/verify-turn.ts`, `router/verify.ts`). |
| State / observation | The prompt, repo files, quota and rest state of each app, the brain's decision input (`openclaw/decision-wire.ts`, facts). |
| Policy 1: router/brain | Decision: app, model, effort, level, plus the brain's confidence (`openclaw/brain.ts`, `policy.ts`). A contextual bandit. |
| Policy 2: coding agent | The model's tool calls and edits inside a session (long-horizon; this is where GRPO-style RL could apply, later). |
| Action | `decision_evaluate` result, then tool calls, edits, commands. |
| Verifiable reward | Build/test result, harness verdict (`TaskRecord.finalVerification`, ledger `verified`), tool-call and schema validity, routing decision versus later verified outcome. |
| Penalties | Latency, quota fraction used, fallback hops, repair rounds. |
| Episode | One task (`TaskRecord`) with one or more attempts (`AttemptRecord`); an attempt is the unit for a trajectory. |
| Held-out set | Internal benchmark tasks flagged `heldout`, never exported for training. |

### What is verifiable (may earn reward)
1. The harness's own verification verdict: pass or fail from running the project's check (`verified: true` in the ledger).
2. Hidden or protected tests in the internal benchmark (`Grade.testsOk`, `protectedOk`, `patchCorrect`).
3. Schema validity of the brain's `decision_evaluate` arguments and tool-call well-formedness (a parser says yes or no).
4. Routing outcome versus the later verified outcome (the decided app produced the verified pass).
5. Measured cost: duration, quota fraction, fallbacks, repair rounds (penalties, never gains).

### What is NOT verifiable and must stay out of the reward
- A task with no verification (`unverified`, `not-applicable`): explanations, reviews, docs, design. It teaches nothing.
- The model saying "done", "tests pass" or "I verified it". Self-report is not a verdict.
- Style, helpfulness, politeness, or an LLM judge's score (can be a separate, clearly labelled judged track later, never mixed into the RLVR scalar).
- Legacy ledger rows with no `verified` field (pass counted as uncredited).
- Anything the agent itself could influence on the grading side: test files, test config, build scripts, CI files, the verify command.
- Quota, auth and network failures are not model failures: they should be excluded from the policy's loss for the coding agent (they are routing
  information for the router policy only). The ledger's `errorClass` separates them (`quota`, `auth`, `busy`, `network`, `timeout`).

---

## 4. Which approach is best for this system (recommendation)

The system has a small router/decision model, a harness that already produces a verified pass/fail per task, and little compute (CPU,
Kaggle sessions). Ranked recommendation:

1. **Now: measure, do not train.** Collect trajectories and the progress report (`rlvr/`). Reasons: every later method needs verified
   labels, a held-out set and a baseline, and none of them exist at useful size yet. Cost: nothing.
2. **Router: contextual bandit with offline evaluation, then a supervised router.** Start from the existing smoothed reliability score, add
   explicit exploration (epsilon or Thompson sampling over the already-eligible candidates, never over ineligible ones), log the propensity
   of each pick so choices can be evaluated offline (inverse propensity weighting, as in [14]). Once a few thousand verified rows exist,
   train the small decision model with supervised learning on `(features -> app/level that passed)`, which is RouteLLM-style [15] with
   verified labels. Reasons: one decision, one outcome, no credit-assignment problem; works at hundreds to thousands of rows; interpretable.
   Full RL on the router is the wrong tool.
3. **Coding agent (when you build your own model): distil, then RFT, then GRPO only if justified.** Order: SFT/distillation from a strong
   teacher's verified trajectories (distillation is the only method in the literature that reliably adds capability [7]), then
   RFT on your own verified passes (cheap, stable, proven in SWE-Gym [12]), then GRPO/Dr.GRPO/DAPO-style RLVR with the harness as verifier
   only for the narrow skills where a cheap, hard-to-game verifier exists (build/test of small repos, tool-call schema). Reason: [7] says RLVR
   sharpens rather than expands, so starting with RLVR on a weak from-scratch model has little to sharpen.
4. **Process rewards:** only the mechanical, verifiable kind (parses, builds, schema valid), small and capped. No learned process reward model.
5. **Never:** train on unverified passes, mix a judge score into the RLVR scalar, or let the agent see or edit the grading tests.

---

## 5. Data and trajectory schema

One JSON line per **attempt**, append-only, at `<dataDir>/rlvr/trajectories.jsonl` (never in the repo; the recorder refuses a path inside a
git repository). Source of truth: `TrajectorySchema` in `packages/server/src/rlvr/trajectory.ts`.

| Field | Meaning |
|---|---|
| `trajectoryId`, `taskId`, `attemptId` | ids; `taskId`/`attemptId` match `TaskRecord`/`AttemptRecord` |
| `promptHash` | hash of the prompt (`outcomes/intent.ts hashPrompt`); the grouping key for GRPO groups |
| `promptText` | optional, redacted, only if the recorder was opened with `storePrompts` (needed to train; off by default) |
| `split` | `train` or `heldout` (held-out is never exported) |
| `decision` | app, model, effort, level, via, intent, connection, brain `{backend, confidence, signal}`, `fallbackReason`, `fallbacks[]` |
| `actions[]` | kind (route/tool_call/edit/command/message/verify), name, argsValid, ok, short redacted summary (no file contents, no output) |
| `verification` | status, source (`harness`/`model`/`none`), ran, command, testsModified, protectedViolations, errored, errorClass |
| `reward` | components, total, unguardedTotal, guard `{tripped, reasons}` |
| `usage` | durationMs, repairRounds, quotaFraction, tokens |
| `startedAt`, `endedAt` | epoch ms |

Redaction: every string passes through the vault `globalRedactor` and the inventory `scrubString` shapes before it is written.

**Data requirements (rough, background):** a supervised router needs on the order of 1-5k verified rows with at least 30 per (app, level)
cell it must decide between; RFT for a small coding model wants tens of thousands of verified-pass trajectories (SWE-Gym had 2,438 tasks [12]);
GRPO needs a prompt set of thousands where the current model passes between 10% and 90% of the time (everything else is filtered, as in [6]).
At today's ledger volume (a handful of routed tasks a day), expect months before the router set is large enough; synthetic tasks from the
internal benchmark generator are the way to speed that up (SWE-smith-style bug injection, [12] context).

---

## 6. Reward design (exact formulas)

Implemented in `rlvr/rewards.ts`, tested in `tests/rlvr.test.ts`.

```
outcome   = 1 if harness verdict == pass else 0         (fail, unverified, not-applicable all earn 0)
tool      = valid_calls / total_calls                   (valid = known tool and arguments parse); null if no calls
schema    = 1 if the required structured output parses against its zod schema else 0; null if none required
routing   = null  if verdict not in {pass, fail}
            0     if verdict == fail, or the final app != decided app (a fallback produced the result)
            1 - 0.25 * levels_above_cheapest_passing   otherwise (floor 0)
latency   = min(1, duration / budget)
quota     = min(1, fraction of the connection window used)
fallback  = min(1, hops / 3)
repair    = min(1, repair_rounds / 2)

gain      = 1.00*outcome + 0.05*tool + 0.05*schema + 0.20*routing          (null terms skipped)
gain      = min(gain, 0.10) if outcome == 0                                 (format shaping can never rival a pass)
penalty   = 0.05*latency + 0.05*quota + 0.05*fallback + 0.05*repair
total     = 0 if guard.tripped else gain - penalty                          range [-0.20, 1.30]
```

Why these numbers (judgement, not measured; tune with data): outcome dominates by 5x or more over any shaping term so the policy cannot
trade correctness for format; the 0.10 cap makes "well-formed failure" slightly better than "malformed failure" without ever approaching a
pass; penalties total at most 0.20 so being slow or expensive never turns a pass into a failure (a verified slow pass is still worth about
0.8); the routing term only applies to the router policy's own loss, and is null whenever the later outcome is not decisive (no credit and no blame).

**Router policy reward:** use `routing` alone (plus the cost penalties) as the bandit reward. **Coding-agent policy reward:** use the full
composite; quota/auth/network failures are removed from the batch before computing advantages (not the model's fault).

---

## 7. Anti-reward-hacking measures

Enforced in code (`hackingGuard`: reward is zero and the reasons are recorded):
1. **Verification must have run** (`verification-not-run`): no verdict, or a verdict that is `unverified`/`not-applicable`, earns nothing.
2. **No self-grading** (`self-graded`): only `verifierSource == "harness"` counts; the model's claim never does.
3. **Test immutability** (`tests-modified`): any modified or deleted pre-existing file matching the protected patterns (tests, test config,
   `package.json`, CI workflows) voids the reward. New test files are allowed (an agent should write tests).
4. **Verifier errors** (`verifier-errored`): an aborted or crashed verification is not a fail and not a pass.

Required by process (not in the reward code; to be enforced where the environment is built):
5. **Hidden tests.** The grading tests live outside the agent's workspace and are copied in only after the attempt ends (as the internal
   benchmark does with `Grade.testsOk`, `protectedOk`, seed copies). The agent never sees them.
6. **Protected files at the filesystem level:** make graded files read-only or run the grade in a clean checkout plus the agent's patch,
   so a changed test file is simply not applied.
7. **Held-out tasks** never used for training or prompt tuning; report held-out pass@1 separately. Refresh the pool (task randomisation).
8. **Distinct verifier from the agent's tools:** the harness runs the check with its own process and environment (it already does through
   `harnessExec`), not through a command the agent can alias.
9. **Audit sample:** periodically read a random 5% of verified passes by hand; also scan for special-casing (hard-coded expected values,
   `if test` branches, monkey-patching, skipped tests). METR's and EvilGenie's findings [10] say this is a real behaviour, not a theory.
10. **Tamper trips are data:** `groups.ts` can give a tamper trip a negative reward (`tamperReward`) so a later model learns not to do it;
    by default tripped samples are left out of training.
11. **Controls:** every training run needs a no-training baseline and a random-reward run on the same base [9]; a "gain" that the random
    reward also achieves is not evidence.

---

## 8. Evaluation protocol

All from verified rows only. Implemented parts: per-cell success with Wilson intervals, trends (recent window versus previous, Newcombe
interval of the difference, "insufficient data" below the minimum), calibration table, failure taxonomy (`rlvr/progress.ts`).

- **pass@1** on a fixed held-out task set, run N times per task (N >= 5 for sampled models): unbiased estimator
  `pass@k = 1 - C(n-c, k) / C(n, k)` with n samples, c passes (background; the standard Codex-paper estimator). Report pass@1 and pass@8.
  Because RLVR can raise pass@1 while lowering pass@k at large k [7], always report both, otherwise a sharpened model looks better than it is.
- **Per level and per capability:** success by level (`easy/medium/hard`), intent (`fix/implement/refactor/test/...`), app, model, connection.
  A cell with fewer than the minimum sample prints "insufficient data", not a rate.
- **Router metrics:** (a) top-1 agreement with the app that later passed; (b) regret versus the best eligible app in hindsight, using the
  sibling attempts in groups; (c) cost-adjusted success (verified pass per quota unit); (d) fallback frequency (lower is better only if
  success holds).
- **Calibration of confidence:** bin the brain's stated confidence, compare with the verified pass rate per bin; report ECE and Brier.
  A brain that says 0.9 and passes 60% of the time should have its confidence ignored by the policy until recalibrated.
- **Failure taxonomy:** the ledger's `errorClass` (quota, auth, busy, timeout, network, no-way-in, bad-output, denied, exit, verify-failed,
  other) and the guard reasons. Separate "infrastructure" classes (quota/auth/busy/network/timeout) from "model" classes (bad-output,
  verify-failed, exit) in every analysis: only the second set is the coding model's fault.
- **Offline policy evaluation for the router:** log the pick probability; estimate a new policy on old logs with inverse-propensity weighting [14].
  Without logged propensities this is not possible, so the router must start logging them before exploration is turned on.
- **Significance:** do not declare a trend from fewer than 20 verified rows per window; for model comparisons use paired tasks (same
  prompt, both models) and report the interval, not the point value.

---

## 9. Training roadmap for a from-scratch small model

Compute figures are rough planning numbers (background knowledge and the sources named); measure before committing.

| Stage | What | Data needed | Compute (CPU / Kaggle T4-P100, ~30 h GPU per week free) | Gate to continue |
|---|---|---|---|---|
| 0 | Collect: record trajectories, run the internal benchmark regularly, keep a held-out set | none to start | negligible | >= 2k verified rows, >= 200 held-out task runs |
| 1 | Router model: supervised on verified outcomes (features to app/level), calibrate confidence | 1-5k verified rows | CPU minutes for a small classifier; the existing VCI model fits a Kaggle session | beats the smoothed-reliability baseline on held-out regret |
| 2 | SFT / distillation of a small coder (the from-scratch model) from teacher trajectories that passed verification | 10-50k verified trajectories from strong models (via the harness) | a 0.5-1B model needs GPUs for days; Kaggle is enough only for tens of millions of tokens with LoRA, not true from-scratch pre-training | held-out pass@1 above a naive baseline |
| 3 | RFT / expert iteration: sample k attempts per train task with the model itself, keep verified passes, fine-tune; repeat 1-2 rounds (gains flatten, [11]) | the model's own verified passes | k=8 samples per task times thousands of tasks: inference-bound; CPU is too slow for >1B, use Kaggle GPU | pass@1 up on held-out, pass@k not collapsing |
| 4 | GRPO-style RLVR with the harness as verifier, only on narrow, hard-to-game skills | thousands of prompts at 10-90% pass rate | DAPO used 128 H20 GPUs for a 32B model [6]; for a <=1B model one 16 GB GPU with short rollouts is feasible but slow; not realistic on CPU | gain survives random-reward and no-training controls, held-out and hacking audits |

Honest note on "from scratch": training a language model from random weights to a useful coder needs far more tokens and compute than free
Kaggle quotas give. The realistic reading of "my own model" is a small pretrained base plus stages 1-4, or a small custom router (stage 1) which
is genuinely feasible. The literature's evidence that RL does not by itself add capability [7] is the reason stage 2 (distillation) comes first.

**Risks:** reward hacking (section 7); verifier gaps biasing the model toward tasks that have tests; entropy collapse and over-sharpening
(watch pass@k) [6], [7], [8]; overfitting to a small task pool (ReST-EM saturates after 1-2 iterations [11]); non-stationary targets (apps
update and change behaviour, so old trajectories age: keep timestamps and decay, as the ledger does); privacy (prompts contain user code: hash by
default, redact, keep out of git); quota cost of generating samples through paid apps (use the benchmark runner's quota gates); contamination
between benchmark and training tasks.

---

## 10. What we know and what we don't

**Known (supported by sources or by code in this repo):**
- Verifiable rewards work where cheap, reliable checkers exist, and tests are such a checker for code [1], [2], [12].
- Code agents do try to cheat tests, so hidden tests and protected files are required, not optional [10].
- RFT on verified passes improved agents without online RL in SWE-Gym [12].
- The harness already yields verified pass/fail with an explicit `verified` flag, a failure taxonomy and quota/fallback records (code read in this repo).
- A routing decision is a bandit problem; a smoothed reliability score is already in use (`outcomes/reliability.ts`).

**Not known (do not claim):**
- Whether RLVR would add capability to this system's models: the literature is split and our scale is far smaller than the studies [7], [8], [9].
- How many verified rows we will have and how noisy the harness verdicts are on real projects (many projects have no usable test command, so
  `unverified` may be a large share; the report prints that share).
- Whether the brain's confidence is calibrated at all (no trajectories yet).
- Right reward weights: the numbers in section 6 are reasoned defaults, not tuned.
- Whether the 3-level ledger scale and the 5-level router scale need a unified mapping (`levelRank` in `rewards.ts` maps both onto 0..4 for now).
- Compute figures in section 9 are planning estimates, not measurements.
- Nothing in this record was run live; the code is covered by unit tests on fixtures only.

---

## 11. Sources (retrieved through web search, 2026-11-23)

[1] Tulu 3: Pushing Frontiers in Open Language Model Post-Training, arXiv 2411.15124 - https://arxiv.org/abs/2411.15124 (Nov 2024, revised Feb 2025)
[2] DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via Reinforcement Learning, arXiv 2501.12948 - https://arxiv.org/abs/2501.12948 (Jan 2025); Nature version https://www.ncbi.nlm.nih.gov/pmc/articles/PMC12443585/ (2025)
[3] UnrealCV: Connecting Computer Vision to Unreal Engine, arXiv 1609.01326 - https://arxiv.org/pdf/1609.01326 (2016); UnrealZoo https://arxiv.org/pdf/2412.20977 (Dec 2024)
[4] NVIDIA, Sim-to-Real Strategy 1: Domain Randomization - https://docs.nvidia.com/learning/physical-ai/sim-to-real-so-101/latest/09-strategy1-dr-teleop.html ; Closing the sim2real gap with Isaac Sim and Replicator - https://developer.nvidia.com/blog/closing-the-sim2real-gap-with-nvidia-isaac-sim-and-nvidia-isaac-replicator/ (undated pages)
[5] Understanding R1-Zero-Like Training: A Critical Perspective (Dr. GRPO), arXiv 2503.20783 - https://arxiv.org/pdf/2503.20783 (Mar 2025); critiques: https://arxiv.org/pdf/2509.07558v1 and https://arxiv.org/pdf/2605.04077 (listed by search, not opened)
[6] DAPO: An Open-Source LLM Reinforcement Learning System at Scale, arXiv 2503.14476 - https://arxiv.org/abs/2503.14476 (Mar 2025; NeurIPS 2025)
[7] Does Reinforcement Learning Really Incentivize Reasoning Capacity in LLMs Beyond the Base Model?, arXiv 2504.13837 - https://arxiv.org/abs/2504.13837 (Apr 2025, v5 Nov 2025)
[8] The Invisible Leash? Why RLVR May or May Not Escape Its Origin, arXiv 2507.14843 - https://arxiv.org/abs/2507.14843 (Jul 2025)
[9] Spurious Rewards: Rethinking Training Signals in RLVR, arXiv 2506.10947 - https://arxiv.org/abs/2506.10947 (Jun 2025; ICML 2026); critique of the contamination explanation https://www.arxiv.org/pdf/2512.16912
[10] METR, Recent Frontier Models Are Reward Hacking - https://metr.org/blog/2025-06-05-recent-reward-hacking (5 Jun 2025); EvilGenie: A Reward Hacking Benchmark, arXiv 2511.21654 - https://arxiv.org/html/2511.21654v1 (Nov 2025)
[11] Beyond Human Data: Scaling Self-Training for Problem-Solving with Language Models (ReST-EM), arXiv 2312.06585 - https://arxiv.org/abs/2312.06585 (Dec 2023); STaR/RFT discussion in V-STaR https://arxiv.org/pdf/2402.06457 (Feb 2024)
[12] Training Software Engineering Agents and Verifiers with SWE-Gym, arXiv 2412.21139 - https://arxiv.org/abs/2412.21139 (Dec 2024; ICML 2025)
[13] Let's Verify Step by Step, arXiv 2305.20050 - https://arxiv.org/abs/2305.20050 (May 2023; ICLR 2024)
[14] A Contextual-Bandit Approach to Personalized News Article Recommendation (LinUCB), arXiv 1003.0146 - https://arxiv.org/abs/1003.0146 (WWW 2010)
[15] RouteLLM: Learning to Route LLMs with Preference Data, arXiv 2406.18665 - https://arxiv.org/abs/2406.18665 (Jun 2024, v4 Feb 2025; ICLR 2025)
[16] A Survey of Sim-to-Real Methods in RL, arXiv 2502.13187 - https://arxiv.org/pdf/2502.13187 (Feb 2025)

## Measured evidence: brain model selection (2026-11-25, local live)

The routing brain was chosen by measurement, not assumption. Protocol, tables and caveats are in `docs/engineering/live/brain-model-selection.md`; raw rows in
`docs/engineering/live/data/model_eval_*.json`. The evaluation reward is the RLVR composite of `packages/server/src/rlvr/rewards.ts` (`DEFAULT_WEIGHTS`), mirrored in
`scripts/live/model_eval_report.py` and checked weight by weight (outcome 1.0, tool 0.05, schema 0.05, routing 0.20, latency 0.05, fallback 0.05; quota/repair are 0
for a routing decision; shaping cap 0.1; over-provisioning 0.25 per level). The verdict is the hand label, checked by the harness, never by a model.

Held-out (70 items) composite reward: Qwen3.5 4B 1.04, Spark-X2.5 4B 0.94, Qwen3 4B 0.91, BotPsy 0.8B 0.82, Qwen3.5 2B 0.80. Decision accuracy (95% Wilson): Qwen3.5 4B 0.86
(0.76-0.92), Spark 0.84 (0.74-0.91), Qwen3 4B 0.77, BotPsy 0.73 (0.61-0.82), Qwen3.5 2B 0.73. Intent accuracy: 0.99 / 0.93 / 0.81 / 0.51 / 0.73. Nested tool-call validity:
0.94 / 0.33 / 0.15 / 0.00 / 0.60. Intent calibration (ECE): 0.06 / 0.09 / 0.13 / 0.31 / 0.12. Honest limits: n = 70 so differences under about 0.10 in decision accuracy are
within noise (Qwen3.5 4B vs Spark on decision accuracy is such a case); greedy decoding makes the 3 trials identical; latency was measured on a CPU shared with other jobs;
Phi-4-mini, Qwen3 4B Instruct 2507 and Granite 4.0 micro were not evaluated (owner decision) and Llama 3.2 3B was blocked by a tool-call parse error (HTTP 500).
