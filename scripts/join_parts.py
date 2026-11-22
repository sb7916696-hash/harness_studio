r"""
Joins the downloaded parts of a Kaggle results zip back into one zip and checks it.

    python scripts/join_parts.py <folder with the .partNNN files and the .manifest.json> <output zip>

Example (PowerShell):
    python scripts\join_parts.py "$env:USERPROFILE\Downloads" "C:\REA-ClaudeCode\harness-studio\vci_brain\vci_s_results.zip"

The manifest holds the SHA-256 of the whole zip. A missing or damaged part is reported and nothing is written.
If several results were split (vci_s_results.zip and vci_m_results.zip) pass --name to choose one.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path


def join(folder: Path, out: Path, name: str | None) -> None:
    manifests = sorted(folder.glob(f"{name or '*'}.manifest.json"))
    if not manifests:
        raise SystemExit(f"no *.manifest.json found in {folder}")
    if len(manifests) > 1 and name is None:
        raise SystemExit("several manifests found (" + ", ".join(m.name for m in manifests) + "); choose one with --name, e.g. --name vci_s_results.zip")
    manifest = json.loads(manifests[0].read_text(encoding="utf-8"))
    data = bytearray()
    for part in manifest["parts"]:
        path = folder / part
        if not path.exists():
            # a browser may have renamed a repeated download, e.g. "name (1).part000"
            stem, _, tail = part.rpartition(".")
            matches = sorted(folder.glob(f"{stem} (*).{tail}"))
            if not matches:
                raise SystemExit(f"missing part: {part} (looked in {folder})")
            path = matches[0]
        data += path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if len(data) != manifest["size"] or digest != manifest["sha256"]:
        raise SystemExit(f"the parts do not add up: size {len(data)} vs {manifest['size']}, hash {digest[:12]} vs {manifest['sha256'][:12]}; download the parts again")
    out.write_bytes(data)
    print(f"joined {len(manifest['parts'])} parts into {out} ({len(data) / 1e6:.1f} MB), hash verified")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--name", default=None, help="zip name the manifest belongs to, for example vci_s_results.zip")
    args = ap.parse_args()
    join(args.folder, args.out, args.name)
