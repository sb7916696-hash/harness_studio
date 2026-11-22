"""
Fetches the approved documentation repositories (sources.DOC_REPOS) as shallow, sparse git checkouts, pinned
to an exact commit, and records them in vci_brain/data/manifests/docs_manifest.jsonl.

    python -m vci_brain.data.collection.fetch_docs

Only the listed documentation folders are checked out (plus the repository's root files, which include its
LICENSE). No full clone and no history.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from vci_brain.data.collection.sources import DOC_REPOS, DocRepo

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DEST = ROOT / "vci_brain" / "artifacts" / "data" / "raw" / "docs"
DEFAULT_MANIFEST = ROOT / "vci_brain" / "data" / "manifests" / "docs_manifest.jsonl"
TEXT_SUFFIXES = {".md", ".mdx", ".markdown", ".rst", ".txt"}
ENV = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}


def git(*args: str, cwd: Path | None = None) -> str:
    result = subprocess.run(["git", *args], cwd=cwd, env=ENV, capture_output=True, text=True, timeout=1800)
    if result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {result.stderr.strip()[:300]}")
    return result.stdout.strip()


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fetch(doc: DocRepo, dest_root: Path) -> dict:
    dest = dest_root / doc.repo.replace("/", "__")
    if not (dest / ".git").exists():
        dest_root.mkdir(parents=True, exist_ok=True)
        git("clone", "--depth", "1", "--branch", doc.branch, "--filter=blob:none", "--sparse", f"https://github.com/{doc.repo}.git", str(dest))
    git("sparse-checkout", "set", *doc.paths, cwd=dest)
    commit = git("rev-parse", "HEAD", cwd=dest)

    text_files = [p for p in dest.rglob("*") if p.is_file() and ".git" not in p.relative_to(dest).parts and p.suffix.lower() in TEXT_SUFFIXES]
    license_files = sorted(p for p in dest.iterdir() if p.is_file() and p.name.upper().startswith(("LICENSE", "COPYING", "NOTICE")))
    return {
        "id": f"docs:{doc.repo}",
        "repo": doc.repo,
        "url": f"https://github.com/{doc.repo}",
        "branch": doc.branch,
        "commit": commit,
        "paths": list(doc.paths),
        "file": str(dest.relative_to(ROOT)).replace("\\", "/"),
        "text_files": len(text_files),
        "text_bytes": sum(p.stat().st_size for p in text_files),
        "license_files": {p.name: sha256_of(p) for p in license_files},
        "declared_license": doc.declared_license,
        "license_source": doc.license_source,
        "retrieved_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    DEFAULT_MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    done = set()
    if DEFAULT_MANIFEST.exists():
        done = {json.loads(line)["repo"] for line in DEFAULT_MANIFEST.read_text(encoding="utf-8").splitlines()}
    failed = 0
    for doc in DOC_REPOS:
        if doc.repo in done:
            print(f"{doc.repo}: already recorded, skipped")
            continue
        try:
            record = fetch(doc, DEFAULT_DEST)
        except Exception as error:
            failed += 1
            print(f"{doc.repo}: FAILED: {error}")
            continue
        with open(DEFAULT_MANIFEST, "a", encoding="utf-8") as out:
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
        print(f"{doc.repo}: {record['text_files']} text files, {record['text_bytes'] / 1e6:.1f} MB, commit {record['commit'][:10]}, license files {list(record['license_files'])}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
