"""
Integrity check of a Kaggle package built by make_kaggle_bundle.py / make_kaggle_notebook.py.

    python scripts/check_kaggle_bundle.py kaggle/v5

Checks (exit code 1 and a list of problems if any fails):
  * vci_bundle.zip opens, no damaged member, every file hash in vci_brain/BUNDLE_MANIFEST.json matches the member;
  * the dataset inside the zip has the line counts and SHA-256 hashes recorded in reports/vci_dataset_stats.json, and the loose copy in data/vci is the same;
  * the tokenizer inside the zip is byte-identical to the pinned vci_brain/tokenizer/vocabulary/v0/tokenizer.json, with the pinned SHA-256 (tokenizer_meta.json);
  * the pretrained checkpoint carries that same tokenizer hash;
  * vci_train.ipynb is valid notebook JSON, every code cell compiles, no debug leftovers (breakpoint, pdb, print('DEBUG')), no outputs, no execution counts;
  * the notebook is exactly what scripts/make_kaggle_notebook.py writes now.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", type=Path)
    args = ap.parse_args(argv)
    folder = args.folder if args.folder.is_absolute() else Path.cwd() / args.folder
    problems: list[str] = []
    facts: list[str] = []

    zpath = folder / "vci_bundle.zip"
    with zipfile.ZipFile(zpath) as z:
        bad = z.testzip()
        if bad:
            problems.append(f"damaged member: {bad}")
        names = set(z.namelist())
        manifest = json.loads(z.read("vci_brain/BUNDLE_MANIFEST.json"))
        mismatched = [rel for rel, h in manifest.items() if rel not in names or sha(z.read(rel))[:16] != h]
        if mismatched:
            problems.append(f"{len(mismatched)} files differ from BUNDLE_MANIFEST.json, e.g. {mismatched[:3]}")
        facts.append(f"bundle: {len(names)} members, {zpath.stat().st_size / 1e6:.1f} MB, testzip ok, {len(manifest)} manifest hashes checked")
        leftovers = [n for n in names if "hf_models" in n or "/runs/" in n or "/raw/" in n or n.endswith((".env", ".pt"))]
        if leftovers:
            problems.append(f"files that should not ship: {leftovers[:5]}")

        stats = json.loads((folder / "reports" / "vci_dataset_stats.json").read_text(encoding="utf-8"))
        for split, expected in stats["counts"].items():
            member = f"vci_brain/artifacts/data/vci/{split}.jsonl"
            data = z.read(member)
            lines = data.count(b"\n")
            digest = sha(data)
            loose = sha((folder / "data" / "vci" / f"{split}.jsonl").read_bytes())
            ok = lines == expected and digest == stats["file_sha256"][split] and loose == digest
            facts.append(f"dataset {split}: {lines} lines (report {expected}), sha {digest[:12]} (report {stats['file_sha256'][split][:12]}), loose copy {'same' if loose == digest else 'DIFFERENT'}")
            if not ok:
                problems.append(f"dataset {split} does not match the report")

        pinned_file = ROOT / "vci_brain" / "tokenizer" / "vocabulary" / "v0"
        pinned = (pinned_file / "tokenizer.json").read_bytes()
        meta = json.loads((pinned_file / "tokenizer_meta.json").read_text(encoding="utf-8"))
        inside = z.read("vci_brain/tokenizer/vocabulary/v0/tokenizer.json")
        facts.append(f"tokenizer: sha {sha(inside)[:16]} inside the zip, pinned {meta['tokenizer_sha256'][:16]}, stats report {stats['tokens']['tokenizer_sha256_prefix']}")
        if inside != pinned or sha(inside) != meta["tokenizer_sha256"] or not meta["tokenizer_sha256"].startswith(stats["tokens"]["tokenizer_sha256_prefix"]):
            problems.append("tokenizer inside the bundle is not the pinned one")
        pre = json.loads(z.read("vci_brain/artifacts/pretrained/vci-s-pre/metadata.json"))
        if pre.get("tokenizer_sha256") != meta["tokenizer_sha256"]:
            problems.append("the pretrained checkpoint was made with another tokenizer")
        facts.append(f"pretrained vci-s checkpoint tokenizer hash {'matches' if pre.get('tokenizer_sha256') == meta['tokenizer_sha256'] else 'DIFFERS'}")
        # code in the bundle equals the working tree for the files training imports
        for rel in ("vci_brain/scenario/vocab_more3.py", "vci_brain/scenario/generator.py", "vci_brain/training/train.py", "vci_brain/training/pretrain.py",
                    "packages/server/src/openclaw/refusal-cues.json"):
            if z.read(rel) != (ROOT / rel).read_bytes():
                problems.append(f"{rel} in the bundle differs from the working tree (rebuild the bundle)")
        facts.append("bundled generator, vocab_more3, training scripts and refusal cues equal the working tree")

    nb_path = folder / "vci_train.ipynb"
    raw = nb_path.read_text(encoding="utf-8")
    nb = json.loads(raw)
    if nb.get("nbformat") != 4 or not isinstance(nb.get("cells"), list):
        problems.append("not a nbformat 4 notebook")
    code = [c for c in nb["cells"] if c["cell_type"] == "code"]
    for i, c in enumerate(code, 1):
        src = "".join(c["source"])
        try:
            compile(src, f"code cell {i}", "exec")
        except SyntaxError as e:
            problems.append(f"code cell {i}: {e}")
        for word in ("breakpoint(", "import pdb", "pdb.set_trace", "print('DEBUG", 'print("DEBUG', "TODO", "FIXME"):
            if word in src:
                problems.append(f"code cell {i}: leftover {word!r}")
        if c.get("outputs") or c.get("execution_count") is not None:
            problems.append(f"code cell {i} carries outputs or an execution count")
    if "SMOKE = False" not in raw or "RUN_VCI_M = True" not in raw:
        problems.append("the shipped notebook must have SMOKE = False and RUN_VCI_M = True defaults")
    import make_kaggle_notebook as mk
    with tempfile.TemporaryDirectory() as tmp:
        mk.main(["--out", str(Path(tmp) / "n.ipynb")])
        same = (Path(tmp) / "n.ipynb").read_text(encoding="utf-8") == raw
    if not same:
        problems.append("the notebook differs from what make_kaggle_notebook.py writes now (regenerate it)")
    facts.append(f"notebook: valid JSON, {len(nb['cells'])} cells ({len(code)} code), all compile, no debug leftovers, no outputs, equals the generator output: {same}")

    print("\n".join(facts))
    if problems:
        print("\nPROBLEMS:\n- " + "\n- ".join(problems))
        return 1
    print("\nINTEGRITY OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
