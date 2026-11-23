"""Writes kaggle/vci_train.ipynb: the complete one-round training notebook for Kaggle (import it with File > Import Notebook).

    python scripts/make_kaggle_notebook.py                              # kaggle/vci_train.ipynb
    python scripts/make_kaggle_notebook.py --out kaggle/v5/vci_train.ipynb
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

OUT = Path(__file__).resolve().parents[1] / "kaggle" / "vci_train.ipynb"

CELLS = [
    ("markdown", """# VCI BRAIN: one training round on a Kaggle GPU

**Before running:** attach your uploaded bundle dataset under **Add Input**, and set **Settings > Accelerator > GPU T4**.
Then **Save Version > Save & Run All (Commit)**. It stops early, with a clear message, if something is wrong.

This notebook trains **both sizes in one run** and saves results after each stage:

| Cell | What | Time on a T4 |
|---|---|---|
| 1 | find the bundle, check the GPU | under 1 min |
| 2 | **preflight**: each stage for 5 steps, so any error shows now | 3 to 6 min |
| 3 | **vci-s** (13.9M) control training, from the pretrained weights in the bundle | about 25 to 35 min |
| 4 | pack stage 1: `vci_s_results.zip` plus 20 MB download parts. **Download it now**, it is safe even if later stages fail | 1 min |
| 5 | **vci-m** (37.9M) general-language pretraining from a random start (only if `RUN_VCI_M`) | about 1.5 to 2.5 h (estimate) |
| 6 | **vci-m** control training (only if `RUN_VCI_M`) | about 1 to 1.5 h (estimate) |
| 7 | quick evaluation of both (optional) | 5 to 10 min |
| 8 | pack stage 2: `vci_m_results.zip` plus download parts | 1 min |

Total: about 40 to 55 minutes with only vci-s, about 3 to 4.5 hours with both. Set `RUN_VCI_M = False` in cell 1 to stop after vci-s.
The time estimates for vci-m are scaled from the measured vci-s speed (46,000 tokens/s), not measured. **Download the zips from the Output tab
as soon as each stage ends, and keep them.**"""),

    ("code", """# CELL 1: find the bundle, copy the code where it can write, check the GPU, define helpers
RUN_VCI_M = True      # False: stop after vci-s (cells 5 and 6 are then skipped)
SMOKE = False         # True: a few-minute dry run of every cell with tiny settings. Only for testing the notebook; leave False for the real run.

import glob, hashlib, json, os, shutil, subprocess, sys, time, importlib, zipfile, torch

hits = [h for h in glob.glob('/kaggle/input/**/vci_brain', recursive=True) if os.path.exists(h + '/__init__.py')]
print('found:', hits)
if not hits:
    for root, dirs, files in os.walk('/kaggle/input'):
        print(root, dirs[:5], files[:5])
        if root.count('/') > 6: break
    raise SystemExit('vci_brain folder not found: attach the dataset under Add Input')

bundle_root = os.path.dirname(hits[0])                    # the folder that holds vci_brain/ and packages/
for name in ('vci_brain', 'packages'):                    # packages/server/src/cli-catalog.json is read at import
    src = os.path.join(bundle_root, name)
    if os.path.exists(src):
        shutil.copytree(src, '/kaggle/working/' + name, dirs_exist_ok=True)
os.chdir('/kaggle/working')
assert os.path.exists('packages/server/src/cli-catalog.json'), 'cli-catalog.json missing from the bundle: upload the newest vci_bundle.zip'
assert torch.cuda.is_available() or SMOKE, 'No GPU: Settings > Accelerator > GPU T4, then restart the session'
print(torch.__version__, '| GPU:', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'none (SMOKE dry run)', '| SMOKE:', SMOKE)
print(sorted(os.listdir('vci_brain/artifacts/data')))     # expect ['pretrain', 'vci']
importlib.import_module('vci_brain.training.pretrain'); importlib.import_module('vci_brain.training.train'); print('imports ok')

# run a command, show its output live, keep it in a log file, return the exit code (never raises)
def run(args, log):
    os.makedirs(os.path.dirname(log), exist_ok=True)
    print('$', ' '.join(args), flush=True)
    t0 = time.time()
    with open(log, 'w') as f:
        p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        for line in p.stdout:
            sys.stdout.write(line); f.write(line)
        p.wait()
    print(f'[exit code {p.returncode} after {(time.time() - t0) / 60:.1f} min]', flush=True)
    return p.returncode

def have(path):
    return os.path.exists(os.path.join(path, 'config.json')) and os.path.exists(os.path.join(path, 'weights.safetensors'))

def tail(log, n=25):
    print('---- last lines of', log); print(''.join(open(log).readlines()[-n:]))

# zip the given files, and also split the zip into 20 MB parts with a manifest (a big single download can fail in the browser)
def pack(zipname, files):
    files = [f for f in dict.fromkeys(files) if os.path.exists(f)]   # no duplicates: a file listed twice would be written twice into the zip
    with zipfile.ZipFile(zipname, 'w', zipfile.ZIP_DEFLATED) as z:
        for f in files: z.write(f)
    data = open(zipname, 'rb').read()
    os.makedirs('download', exist_ok=True)
    parts = []
    for i in range(0, len(data), 20_000_000):
        name = f'download/{zipname}.part{i // 20_000_000:03d}'
        open(name, 'wb').write(data[i:i + 20_000_000]); parts.append(name)
    manifest = f'download/{zipname}.manifest.json'
    json.dump({'sha256': hashlib.sha256(data).hexdigest(), 'parts': [os.path.basename(p) for p in parts], 'size': len(data)}, open(manifest, 'w'))
    print(f'{zipname}: {len(files)} files, {len(data) / 1e6:.1f} MB, {len(parts)} parts in download/')
    print('sha256', hashlib.sha256(data).hexdigest(), '(also in', manifest + ')')
    print('if the single zip will not download: download every .part file and the .manifest.json, then on your PC: python scripts/join_parts.py <folder> <out.zip> --name', zipname)
    return parts + [manifest]

PY = [sys.executable, '-u', '-m']
# settings that differ in a SMOKE dry run (tiny batches, a handful of steps, a few examples); the real run uses the full values
PRE_BATCH = ['--batch', '2'] if SMOKE else ['--batch', '32']
SMOKE_PRE = ['--max-steps', '6'] if SMOKE else []
SMOKE_TRAIN = ['--max-steps', '6', '--limit-train', '300', '--limit-val', '100'] if SMOKE else []
TOKEN_BUDGET = '1024' if SMOKE else '8192'
TOK, VALTOK = ('200000', '50000') if SMOKE else ('30000000', '1000000')   # size of the pretraining text sample (the bundle carries both caches)
EVAL_ARGS = ['--limit', '60', '--decode-sample', '10'] if SMOKE else ['--decode-sample', '100']
# the bundle carries the weights of an earlier general-language pretraining of vci-s (validation perplexity 20.9)
PRETRAINED_S = os.path.exists('vci_brain/artifacts/pretrained/vci-s-pre/weights.safetensors')
if PRETRAINED_S:
    shutil.copytree('vci_brain/artifacts/pretrained/vci-s-pre', 'runs/vci-s-pre/best', dirs_exist_ok=True)
    assert have('runs/vci-s-pre/best')
print('pretrained vci-s weights in the bundle:', PRETRAINED_S, '| RUN_VCI_M:', RUN_VCI_M)
"""),

    ("code", """# CELL 2: PREFLIGHT. Each stage for a few steps on the GPU. If anything is going to fail, it fails here (in minutes), not after hours.
def control_args(preset, init, extra):
    return ['--preset', preset, '--init', init, '--epochs', '3', '--lr', '1e-3' if preset == 'vci-s' else '7e-4', '--warmup', '50',
            '--eval-every', '200', '--save-every', '200', '--log-every', '20'] + extra

if not PRETRAINED_S:
    rc = run(PY + ['vci_brain.training.pretrain', '--preset', 'vci-s', '--out', 'runs/check_pre_s', '--tokens', TOK, '--val-tokens', VALTOK,
                   '--epochs', '3', '--max-steps', '5', '--eval-every', '5', '--log-every', '1'] + PRE_BATCH, 'runs/logs/check_pre_s.log')
    if rc != 0 or not have('runs/check_pre_s/best'):
        tail('runs/logs/check_pre_s.log'); raise SystemExit('PREFLIGHT FAILED (vci-s pretraining): copy the lines above and send them to the developer')
INIT_S = 'runs/vci-s-pre/best' if PRETRAINED_S else 'runs/check_pre_s/best'

# control stage for vci-s: first with mixed precision (fast); if that fails, plain fp32. Batches are 8,192 tokens, as in the runs that worked
CTL_ARGS = None
for name, extra in (('fast', ['--token-budget', TOKEN_BUDGET]), ('safe', ['--token-budget', TOKEN_BUDGET, '--no-amp'])):
    rc = run(PY + ['vci_brain.training.train'] + control_args('vci-s', INIT_S, extra) + ['--out', 'runs/check_ctl_s_' + name, '--max-steps', '5', '--limit-val', '300', '--eval-every', '5'],
             f'runs/logs/check_ctl_s_{name}.log')
    if rc == 0 and have(f'runs/check_ctl_s_{name}/best'):
        CTL_ARGS = extra; print('control stage settings that work:', name, extra); break
    tail(f'runs/logs/check_ctl_s_{name}.log')
if CTL_ARGS is None:
    raise SystemExit('PREFLIGHT FAILED (vci-s control training, both settings): copy the lines above and send them to the developer')

if RUN_VCI_M:
    rc = run(PY + ['vci_brain.training.pretrain', '--preset', 'vci-m', '--out', 'runs/check_pre_m', '--tokens', TOK, '--val-tokens', VALTOK,
                   '--epochs', '3', '--max-steps', '5', '--eval-every', '5', '--log-every', '1'] + PRE_BATCH + (['--no-amp'] if CTL_ARGS and '--no-amp' in CTL_ARGS else []), 'runs/logs/check_pre_m.log')
    if rc != 0 or not have('runs/check_pre_m/best'):
        tail('runs/logs/check_pre_m.log'); print('vci-m preflight failed: vci-m will be skipped, vci-s continues'); RUN_VCI_M = False
    else:
        rc = run(PY + ['vci_brain.training.train'] + control_args('vci-m', 'runs/check_pre_m/best', CTL_ARGS) + ['--out', 'runs/check_ctl_m', '--max-steps', '5', '--limit-val', '300', '--eval-every', '5'], 'runs/logs/check_ctl_m.log')
        if rc != 0 or not have('runs/check_ctl_m/best'):
            tail('runs/logs/check_ctl_m.log'); print('vci-m control preflight failed: vci-m will be skipped, vci-s continues'); RUN_VCI_M = False
print('PREFLIGHT OK. RUN_VCI_M =', RUN_VCI_M)
"""),

    ("code", """# CELL 3: vci-s control training (the routing task), starting from the pretrained weights (about 25 to 35 minutes)
rc = run(PY + ['vci_brain.training.train'] + control_args('vci-s', 'runs/vci-s-pre/best' if PRETRAINED_S else INIT_S, CTL_ARGS) + SMOKE_TRAIN + ['--out', 'runs/vci-s-ctl'], 'runs/logs/control_s.log')
if not have('runs/vci-s-ctl/best'):
    tail('runs/logs/control_s.log'); raise SystemExit('vci-s control training did not produce a model: copy the lines above and send them to the developer')
"""),

    ("code", """# CELL 4: pack stage 1. DOWNLOAD vci_s_results.zip (about 52 MB) from the Output tab now. If a single download fails, use the parts in download/.
from IPython.display import FileLink, display
links = pack('vci_s_results.zip', glob.glob('runs/vci-s-ctl/best/*') + ['runs/vci-s-ctl/log.jsonl'] + glob.glob('runs/logs/*_s*.log') + glob.glob('runs/logs/control_s.log'))
display(FileLink('vci_s_results.zip'))
for l in links: display(FileLink(l))
"""),

    ("code", """# CELL 5: vci-m general-language pretraining from a random start (3 passes over the 38M-token sample). Skipped if RUN_VCI_M is False.
if RUN_VCI_M:
    extra = ['--no-amp'] if '--no-amp' in CTL_ARGS else []
    rc = run(PY + ['vci_brain.training.pretrain', '--preset', 'vci-m', '--out', 'runs/vci-m-pre', '--tokens', TOK, '--val-tokens', VALTOK,
                   '--epochs', '3', '--lr', '1.5e-3', '--warmup', '300', '--eval-every', '500', '--save-every', '500', '--log-every', '50'] + PRE_BATCH + SMOKE_PRE + extra, 'runs/logs/pretrain_m.log')
    if not have('runs/vci-m-pre/best'):
        tail('runs/logs/pretrain_m.log'); print('vci-m pretraining did not finish: skipping the rest of vci-m (vci-s results are already packed)'); RUN_VCI_M = False
else:
    print('skipped (RUN_VCI_M is False)')
"""),

    ("code", """# CELL 6: vci-m control training, from its own pretrained weights. Skipped if RUN_VCI_M is False.
if RUN_VCI_M:
    rc = run(PY + ['vci_brain.training.train'] + control_args('vci-m', 'runs/vci-m-pre/best', CTL_ARGS) + SMOKE_TRAIN + ['--out', 'runs/vci-m-ctl'], 'runs/logs/control_m.log')
    if not have('runs/vci-m-ctl/best'):
        tail('runs/logs/control_m.log'); print('vci-m control training did not produce a model')
else:
    print('skipped (RUN_VCI_M is False)')
"""),

    ("code", """# CELL 7 (optional): a first look at the held-out result for each model. The official accept/reject gate runs later on your PC.
for name in ('vci-s-ctl', 'vci-m-ctl'):
    if have(f'runs/{name}/best'):
        try:
            run(PY + ['vci_brain.evaluation.evaluate', '--model', f'runs/{name}/best', '--sets', 'validation', 'test', '--threads', '4'] + EVAL_ARGS + ['--out', f'runs/{name}/eval_kaggle.json'], f'runs/logs/eval_{name}.log')
        except Exception as e:
            print('evaluation skipped:', e)
"""),

    ("code", """# CELL 8: pack stage 2 (and the evaluations). DOWNLOAD vci_m_results.zip too if it exists (it is larger, about 140 MB: use the parts if one download fails).
from IPython.display import FileLink, display
if have('runs/vci-m-ctl/best'):
    links = pack('vci_m_results.zip', glob.glob('runs/vci-m-ctl/best/*') + ['runs/vci-m-ctl/log.jsonl', 'runs/vci-m-ctl/eval_kaggle.json'] + glob.glob('runs/logs/*_m.log') + glob.glob('runs/logs/eval_vci-m-ctl.log'))
    display(FileLink('vci_m_results.zip'))
    for l in links: display(FileLink(l))
links = pack('vci_s_eval.zip', ['runs/vci-s-ctl/eval_kaggle.json', 'runs/logs/eval_vci-s-ctl.log'])   # tiny: the quick evaluation of vci-s
display(FileLink('vci_s_eval.zip'))
print('Done. Download what you need from the Output tab, and keep it.')
"""),
]


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Writes the Kaggle training notebook.")
    ap.add_argument("--out", type=Path, default=OUT, help="the notebook to write (default kaggle/vci_train.ipynb, which a normal run overwrites)")
    args = ap.parse_args(argv)
    out = args.out if args.out.is_absolute() else Path.cwd() / args.out
    cells = []
    for kind, text in CELLS:
        base = {"cell_type": kind, "metadata": {}, "source": text.splitlines(keepends=True)}
        if kind == "code":
            base.update({"execution_count": None, "outputs": []})
        cells.append(base)
    notebook = {"cells": cells, "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"}, "language_info": {"name": "python"}}, "nbformat": 4, "nbformat_minor": 5}
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(notebook, indent=1), encoding="utf-8")
    print("wrote", out)


if __name__ == "__main__":
    main()
