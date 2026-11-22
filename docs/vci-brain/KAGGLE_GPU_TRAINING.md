> **Final round (v5):** the current package is `kaggle/v5/` (corrected dataset, `vci_bundle.zip`, `vci_train.ipynb`); the exact steps, file names, return path and
> acceptance gate are in `KAGGLE_ROUND_V5.md`. The files in `kaggle/` itself are the older rounds and are not touched by v5.

> **Current procedure (v3):** use `kaggle/vci_train.ipynb` and `kaggle/vci_bundle.zip` (the notebook has every command; the cells below are the older manual version).
> The bundle carries the pretrained weights of the first Kaggle run, so the notebook skips pretraining and runs the control stage only
> (about 30 to 45 minutes on a T4). Results come back as `vci_results.zip`; evaluate and apply the gate with
> `python -m vci_brain.evaluation.evaluate --model <runs/vci-s-ctl/best>` and `python -m vci_brain.evaluation.gate --candidate <same>`.

# Training on Kaggle's free GPU

## How access works (and what I cannot do)

I cannot reach your Kaggle account: it needs your login or an API token, and I do not handle credentials. So the split is:

- **I prepare** the code and data bundle (`kaggle/vci_bundle.zip`, about 49 MB) and the exact commands.
- **You run** them in a Kaggle notebook with a GPU turned on, and download the finished model files.
- **I evaluate** what you bring back, locally, with the same evaluator and gate used for every other run.

Nothing private is in the bundle: code, the tokenizer, the synthetic scenario dataset, and tokenised pieces of the licence-checked
public corpus (already cleaned; sources and licences are in `DATA_LICENSES.md`). No API keys, no user data.

## Limits to expect (check Kaggle's current rules; they change)

Free accounts get a limited number of GPU hours per week (about 30 at the time of writing), a GPU such as a T4 (16 GB) or P100, and a
session limit of several hours. Internet access inside a notebook is off unless you enable it (it needs a verified phone number).
The commands below need no internet: the code and data come from the uploaded dataset, and the libraries used (PyTorch, tokenizers,
safetensors, jsonschema, regex, numpy) are normally preinstalled. If an import fails, enable Internet and `pip install` it.

## Steps

1. **Upload the bundle.** Kaggle, Datasets, New Dataset, upload `kaggle/vci_bundle.zip`, name it `vci-bundle`. Kaggle unzips it, so the
   code appears at `/kaggle/input/vci-bundle/vci_brain/`.
2. **New Notebook**, Add Input: your `vci-bundle` dataset. In Settings choose **Accelerator: GPU** (T4 x2 or P100; one GPU is used).
3. **Run these cells.**

   ```python
   # cell 1: copy the code where it can write, and check the GPU
   !cp -r /kaggle/input/vci-bundle/vci_brain /kaggle/working/vci_brain
   %cd /kaggle/working
   import torch; print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_device_name(0))
   ```

   ```python
   # cell 2: general-language pretraining (own random start, 3 passes over the 38M-token sample)
   !python -u -m vci_brain.training.pretrain --preset vci-s --out runs/vci-s-pre --tokens 30000000 --val-tokens 1000000 \
       --epochs 3 --batch 32 --lr 2e-3 --warmup 300 --eval-every 500 --save-every 500 --log-every 50
   ```

   ```python
   # cell 3: control training, starting from the pretrained weights (best checkpoint of cell 2)
   !python -u -m vci_brain.training.train --preset vci-s --init runs/vci-s-pre/best --out runs/vci-s-ctl \
       --epochs 3 --token-budget 32768 --lr 1e-3 --warmup 50 --eval-every 200 --save-every 200 --log-every 20
   ```

   ```python
   # cell 4: pack the results for download (small: weights + config + logs)
   !cd runs && zip -r /kaggle/working/vci_results.zip vci-s-pre/best vci-s-pre/log.jsonl vci-s-ctl/best vci-s-ctl/log.jsonl
   ```

   Use "Save Version, Save & Run All" so the run continues if your browser closes, then download `vci_results.zip` from the notebook's Output.
4. **Bring it back.** Unzip into `harness-studio/vci_brain/artifacts/runs/` (so `runs/vci-s-ctl/best/` exists) and tell me; I run
   `python -m vci_brain.evaluation.evaluate --model vci_brain/artifacts/runs/vci-s-ctl/best` and the gate.

## A bigger model (only after vci-s results are known)

Replace `--preset vci-s` by `--preset vci-m` (37.9M parameters) in cells 2 and 3 (and the run names). It needs more GPU time; a T4 should
still be fine for this size. Do not train a bigger model before seeing whether the data, not the size, is the limit.

## What is verified and what is not

- The scripts were changed to use a GPU (automatic when available, fp16 mixed precision with loss scaling, fp32 with `--no-amp`, checkpoints
  always written as CPU tensors). The **CPU path was tested** after the change; the **CUDA path could not be tested here** (this PC has no
  NVIDIA GPU). If a cell fails on the GPU, send me the error text; fp16 can be switched off with `--no-amp`.
- Expect roughly 20 to 50 times the CPU speed on a T4 for this model size. That is an estimate, not a measurement.
- The pretraining sample is the same 38M tokens the local run uses, passed over three times. More distinct text would help more than
  repeating it; sampling more (a few hours of CPU here) is possible if the first GPU result shows pretraining helps.
