"""
Packs what a Kaggle GPU run needs into one zip: the vci_brain code, the pinned tokenizer, the scenario dataset and the cached
pretraining token blocks. No raw corpora, no old runs, no secrets.

    python scripts/make_kaggle_bundle.py            # writes kaggle/vci_bundle.zip

Upload the zip as a Kaggle Dataset (Kaggle unzips it); see docs/vci-brain/KAGGLE_GPU_TRAINING.md.
"""
from __future__ import annotations

import hashlib
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "vci_brain"
OUT = ROOT / "kaggle" / "vci_bundle.zip"
SKIP_DIRS = {"__pycache__", ".pytest_cache", "runs", "models", "raw", "clean", "intermediate", "tokenizer_candidates", "tests", "benchmarks", "hf_models"}
KEEP_SUFFIX = {".py", ".json", ".jsonl", ".npy", ".md", ".mjs"}


def wanted(path: Path) -> bool:
    rel = path.relative_to(PKG)
    if any(part in SKIP_DIRS for part in rel.parts[:-1]):
        # the pretraining cache and scenario data live under artifacts/data and are kept explicitly below
        return False
    return path.suffix in KEEP_SUFFIX and rel.parts[:2] != ("artifacts", "data")


def main() -> None:
    OUT.parent.mkdir(parents=True, exist_ok=True)
    files: list[Path] = [p for p in PKG.rglob("*") if p.is_file() and wanted(p)]
    files.append(ROOT / "packages" / "server" / "src" / "cli-catalog.json")  # vocab.py reads the application catalog at import
    files += sorted((PKG / "artifacts" / "data" / "vci").glob("*.jsonl"))
    files += sorted((PKG / "artifacts" / "data" / "pretrain").glob("*.npy"))
    files += sorted((PKG / "artifacts" / "pretrained").rglob("*.*"))  # the pretrained checkpoint (own lineage) so Kaggle can skip pretraining
    manifest = {}
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for p in sorted(set(files)):
            rel = p.relative_to(ROOT).as_posix()
            z.write(p, rel)
            manifest[rel] = hashlib.sha256(p.read_bytes()).hexdigest()[:16]
        z.writestr("vci_brain/BUNDLE_MANIFEST.json", json.dumps(manifest, indent=1))
    print(f"{OUT}: {len(manifest)} files, {OUT.stat().st_size / 1e6:.1f} MB")
    for rel in manifest:
        if rel.endswith((".npy", ".jsonl", ".safetensors")) or "tokenizer.json" in rel:
            print("  ", rel)


if __name__ == "__main__":
    main()
