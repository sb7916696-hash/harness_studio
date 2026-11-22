# Kaggle round v5 (the final round): what to upload, what to run, how to bring it back

Everything is in `kaggle/v5/`. The older files in `kaggle/` (`vci_bundle.zip`, `vci_train.ipynb`) are not touched and are not used by this round.
Why v5 exists: the previous model read 31 of 666 legitimate requests as refusals (`ROUTING_ACCURACY.md`, "False refusals: cause and fix"). v5 trains
on a corrected dataset (104 benign "hard negative" templates, `vci_brain/scenario/vocab_more3.py`) with the same tokenizer and the same bundled
pretrained vci-s weights.

I cannot reach your Kaggle account (it needs your login). You do the Kaggle steps; the evaluation and the gate run on this PC.

## 1. What to upload

| File | Size | What it is |
|---|---|---|
| `kaggle/v5/vci_bundle.zip` | 107 MB | the code, the pinned tokenizer, the pretraining caches, the bundled pretrained vci-s weights, and the v5 dataset (120,000 train / 2,966 validation / 4,967 test / 3,000 security examples) |
| `kaggle/v5/vci_train.ipynb` | 16 KB | the notebook (every command is in it) |

The other folders in `kaggle/v5/` (`data/`, `reports/`) are for this PC only (the loose copy of the dataset and its statistics); do not upload them.

1. Kaggle, **Datasets, New Dataset**, upload `vci_bundle.zip`, name it for example `vci-bundle-v5` (Kaggle unzips it). Any name works: the notebook searches
   `/kaggle/input` for the folder `vci_brain`.
2. Kaggle, **Code, New Notebook**, **File, Import Notebook**, choose `vci_train.ipynb`.
3. **Add Input**: your `vci-bundle-v5` dataset. **Settings, Accelerator: GPU T4** (one GPU is used). Internet is not needed.

## 2. Which cells to run

Run everything: **Save Version, Save & Run All (Commit)**. It keeps running if you close the browser. Nothing in the notebook asks for input. The first code
cell has two switches (defaults are the real run): `SMOKE = False` (leave it; `True` is a few-minute dry run that trains 6 steps) and `RUN_VCI_M = True`
(set it to `False` to stop after vci-s).

| Cell | What | Expected time on a T4 (estimate) |
|---|---|---|
| 1 | find the bundle, copy the code, check the GPU | under 1 min |
| 2 | preflight: each stage for 5 steps (an error shows here, not after hours) | 3 to 6 min |
| 3 | vci-s (13.9M) control training from the bundled pretrained weights | about 25 to 35 min |
| 4 | **packs `vci_s_results.zip`** and its download parts | 1 min |
| 5 | vci-m (37.9M) pretraining from a random start | about 1.5 to 2.5 h |
| 6 | vci-m control training | about 1 to 1.5 h |
| 7 | quick evaluation of both (optional) | 5 to 10 min |
| 8 | **packs `vci_m_results.zip`** (and `vci_s_eval.zip`) | 1 min |

**These times are estimates, not measurements of this notebook.** The only measured T4 figures are from run C (`TRAINING_RESULTS.md`): about 46,000
tokens/s for vci-s, 41 min of pretraining and 18 min of control training on 100,000 scenarios. v5 has 120,000 training scenarios (18.8M tokens per pass, 3 passes),
so vci-s control training should take about 20 to 25 min at the run-C speed, and the notebook quotes 25 to 35 min with margin. vci-m times are scaled from the
vci-s speed and have never been run. Total: about 40 to 55 minutes with only vci-s, about 3 to 4.5 hours with both. This PC has no GPU, so none of these
times and no part of the CUDA path was measured here (see section 6).

## 3. What the files are called, and downloading them

The notebook writes, in `/kaggle/working` (the **Output** tab after the run):

| File | Size | Contents |
|---|---|---|
| `vci_s_results.zip` | about 52 MB | `runs/vci-s-ctl/best/` (weights, config, metadata), the training log, the stage logs |
| `download/vci_s_results.zip.part000`, `.part001`, `.part002` and `download/vci_s_results.zip.manifest.json` | 20 MB each | the same zip cut in parts, with its SHA-256 in the manifest |
| `vci_m_results.zip` | about 140 MB | the same for vci-m (`runs/vci-m-ctl/best/`), plus its quick evaluation |
| `download/vci_m_results.zip.partNNN` (about 8) and `.manifest.json` | 20 MB each | the same, in parts |
| `vci_s_eval.zip` | tiny | the quick evaluation of vci-s made on Kaggle (not the official one) |

The Kaggle page sometimes fails to download one big zip (that is why the parts exist). **Download `vci_s_results.zip` as soon as cell 4 has run**: it is
complete even if the vci-m stages fail later. If the single download fails, download all `.part` files and the `.manifest.json` of that zip into one folder
(for example your Downloads folder) and join them; the script refuses to write anything unless the SHA-256 in the manifest matches:

```powershell
cd C:\REA-ClaudeCode\harness-studio
New-Item -ItemType Directory -Force vci_brain\artifacts\runs\kaggle-v5 | Out-Null
python scripts\join_parts.py "$env:USERPROFILE\Downloads" vci_brain\artifacts\runs\kaggle-v5\vci_s_results.zip --name vci_s_results.zip
```

If you downloaded the single zip instead, just put it at `vci_brain\artifacts\runs\kaggle-v5\vci_s_results.zip`. For vci-m use `vci_m_results.zip` in both places.

## 4. Bringing the results back and judging them (exact commands)

The zip holds paths that start with `runs/`, so unzip it **inside** `vci_brain\artifacts\runs\kaggle-v5\`; the model then sits at
`vci_brain\artifacts\runs\kaggle-v5\runs\vci-s-ctl\best` (the same layout as the earlier `kaggle-c\runs\vci-s-ctl\best`):

```powershell
cd C:\REA-ClaudeCode\harness-studio\vci_brain\artifacts\runs\kaggle-v5
Expand-Archive -Force vci_s_results.zip .
cd C:\REA-ClaudeCode\harness-studio

# 1. the official evaluation on the held-out sets (about 10 to 20 minutes on 4 threads; writes eval.json next to the weights unless --out is given)
python -m vci_brain.evaluation.evaluate --model vci_brain\artifacts\runs\kaggle-v5\runs\vci-s-ctl\best --decode-sample 100 --threads 4

# 2. the acceptance gate (reads eval.json from the model folder; records accepted or rejected in vci_brain/artifacts/models/registry.json)
python -m vci_brain.evaluation.gate --candidate vci_brain\artifacts\runs\kaggle-v5\runs\vci-s-ctl\best
```

The gate prints `{"accepted": true/false, "reasons": [...], "version": N}` and exits 0 when accepted, 3 when rejected. For vci-m use
`kaggle-v5\runs\vci-m-ctl\best` instead (extract `vci_m_results.zip` the same way). The v5 aim, the false-refusal rate, is measured by
`python -m vci_brain.evaluation.routing_accuracy --model <the same best folder>`; compare its `testing` row and the refusal-intent precision with the
numbers in `ROUTING_ACCURACY.md` (the generator changed, so compare the metrics, not the rows).

### The gate (`vci_brain/evaluation/gate.py`), all must hold

| Check | Threshold |
|---|---|
| decoded schema validity (reply and decision), on every evaluated set | at least 0.99 |
| decoded system exact match on the test sample | at least 0.85 |
| test exact match (teacher-forced, full test set) | at least 0.90, and above the accepted model's by more than 0.005 (no model accepted yet) |
| security exact match | not more than 0.05 below the test exact match |
| the test and security sets must have been evaluated | yes |

The best earlier candidate (Kaggle run C, `registry.json`) reached 0.51 test exact match, so it was rejected; nothing has been accepted yet (version 0).

## 5. Proof that the return path works (a stand-in, not a result)

A stand-in was made with the real notebook: a CPU dry run of all cells (`SMOKE = True`, `RUN_VCI_M = False`: preflight, 6 training steps from the bundled
weights on the v5 data, packing, a 60-example evaluation, packing of the eval). Its `vci_s_results.zip`, cut into 3 parts with a manifest by cell 4, was joined by
`scripts/join_parts.py` (hash verified), unzipped into `vci_brain/artifacts/runs/kaggle-v5-standin/` (a separate folder so a real result can never be mistaken
for it), evaluated with the command above and judged with the gate command above. Result, as expected: the evaluation took 10 minutes on 4 threads (shared PC) and the 6-step model scored exact match 0.000 on validation, test and security (decoded schema validity 1.0, decoded system exact 0.05 to 0.07); **the gate rejected it** (exit code 3): `test decoded system exact match 0.060 < 0.85 (sample)` and `test exact match 0.000 < 0.9`. Two details of this proof: the evaluation was written with `--out` to a file beside the model folder and passed to the gate with `--eval` (same content as the default `<model>/eval.json` the commands above use), and the gate was run through its Python entry point with its registry folder redirected to a scratch copy, so that this fake model is not recorded in the real `vci_brain/artifacts/models/registry.json` (verified unchanged). A real run with the commands above does record its decision there.

## 6. What is verified and what is not

Verified here (2026-11-16): the bundle and notebook were rebuilt from the current generator and scripts (`scripts/make_kaggle_bundle.py`,
`scripts/make_kaggle_notebook.py`); the integrity check `python scripts/check_kaggle_bundle.py kaggle/v5` passes (zip opens, 98 manifest hashes match, dataset
line counts and SHA-256 equal `reports/vci_dataset_stats.json`, tokenizer inside the zip equals the pinned `vocabulary/v0/tokenizer.json`, sha `e86e4e4c...`, the
pretrained checkpoint carries the same hash, notebook JSON valid, all 8 code cells compile, no debug leftovers, no stored outputs); rebuilding the dataset from
seed 20261113 reproduced the same four SHA-256 hashes; the dry run of all 8 cells ran to the end on CPU.

Not verified: the CUDA and mixed-precision path (no GPU on this PC; if a cell fails on the GPU, send the lines it prints; cell 2 retries without mixed
precision automatically), the vci-m cells (skipped in the dry run), the expected times above, and above all **whether a model trained on the new data passes the gate**:
the gate will reject a model trained for 6 steps, and it can reject the real one too.
