"""
Downloads the approved general-language sources (sources.py) into vci_brain/artifacts/data/raw/ and
writes one provenance record per file to vci_brain/data/manifests/raw_manifest.jsonl.

    python -m vci_brain.data.collection.download --bundle all --dry-run
    python -m vci_brain.data.collection.download --bundle all

- Resumable: an interrupted file continues from the bytes already on disk; a finished file is skipped.
- Only the approved URLs in sources.py are fetched.
- Each file is decompressed once to check integrity (a whole file must end cleanly; a truncated range file
  must still yield documents), and the license values in its first documents are tallied into the manifest.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
import zlib
from collections import Counter
from pathlib import Path

from vci_brain.data.collection.sources import (
    STACKEXCHANGE_LICENSE,
    STACKEXCHANGE_SITES,
    RemoteFile,
    fixed_files,
)

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DEST = ROOT / "vci_brain" / "artifacts" / "data" / "raw"
DEFAULT_MANIFEST = ROOT / "vci_brain" / "data" / "manifests" / "raw_manifest.jsonl"
USER_AGENT = "vci-brain-downloader/0.1 (research; contact: repository owner)"
LICENSE_SAMPLE_DOCS = 3000


def api_json(url: str) -> object:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


_tree_cache: dict[tuple[str, str], list[dict]] = {}


def tree(repo: str, directory: str) -> list[dict]:
    key = (repo, directory)
    if key not in _tree_cache:
        _tree_cache[key] = api_json(f"https://huggingface.co/api/datasets/{repo}/tree/main/{directory}".rstrip("/"))  # type: ignore[assignment]
    return _tree_cache[key]


def remote_size(file: RemoteFile) -> int | None:
    directory = file.path.rsplit("/", 1)[0] if "/" in file.path else ""
    for entry in tree(file.repo, directory):
        if entry["path"] == file.path:
            return (entry.get("lfs") or {}).get("size", entry.get("size"))
    return None


def stackexchange_files() -> list[RemoteFile]:
    files = []
    for site in STACKEXCHANGE_SITES:
        for entry in tree("common-pile/stackexchange", f"{site}/documents"):
            if entry["type"] == "file":
                files.append(RemoteFile(f"stackexchange:{site}", "common-pile/stackexchange", entry["path"], 2,
                                        STACKEXCHANGE_LICENSE, "per-document metadata.license (verified in a 1 MB sample, 2026-11-12)"))
    return files


def plan(bundle: str) -> list[RemoteFile]:
    files = fixed_files() + stackexchange_files()
    if bundle != "all":
        files = [f for f in files if f.bundle == int(bundle)]
    return files


def destination(root: Path, file: RemoteFile) -> Path:
    return root / file.repo.split("/")[1] / file.path


# ---- fetching ----------------------------------------------------------------------------------------------


def fetch(file: RemoteFile, dest: Path, log=print) -> int | None:
    """Fetches the file (or its first byte_limit bytes), resuming. Returns the remote total size if known."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    limit, total, attempt = file.byte_limit, None, 0
    while True:
        have = dest.stat().st_size if dest.exists() else 0
        if limit is not None and have >= limit:
            return total
        range_header = f"bytes={have}-" + ("" if limit is None else str(limit - 1))
        request = urllib.request.Request(file.url, headers={"User-Agent": USER_AGENT, "Range": range_header})
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                content_range = response.headers.get("Content-Range")
                if response.status == 206 and content_range and "/" in content_range:
                    total = int(content_range.rsplit("/", 1)[1])
                elif response.status == 200:
                    total = int(response.headers.get("Content-Length") or 0) or total
                    have = 0  # the server ignored the range: start again
                mode = "ab" if response.status == 206 else "wb"
                last_report = have
                with open(dest, mode) as out:
                    written = have
                    while True:
                        block = response.read(1 << 20)
                        if not block:
                            break
                        if limit is not None and written + len(block) > limit:
                            block = block[: limit - written]
                        out.write(block)
                        written += len(block)
                        if written - last_report >= 25_000_000:
                            last_report = written
                            log(f"    {dest.name}: {written / 1e6:.0f} MB")
                        if limit is not None and written >= limit:
                            break
            size = dest.stat().st_size
            expected = limit if limit is not None else total
            if expected is not None and size < expected:
                raise ConnectionError(f"short read: {size} of {expected} bytes")
            return total
        except urllib.error.HTTPError as error:
            if error.code == 416:  # range not satisfiable: already complete
                return total
            attempt += 1
            if attempt > 8 or error.code in (401, 403, 404):
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
            attempt += 1
            if attempt > 8:
                raise
        wait = min(60, 2**attempt)
        log(f"    {dest.name}: retry {attempt} in {wait}s")
        time.sleep(wait)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 22), b""):
            digest.update(block)
    return digest.hexdigest()


def scan(path: Path) -> dict:
    """One streaming decompression: integrity, document count, and the license values of the first documents."""
    decoder = zlib.decompressobj(wbits=31)
    licenses: Counter[str] = Counter()
    sampled = documents = uncompressed = 0
    leftover = b""
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            try:
                data = decoder.decompress(block)
            except zlib.error as error:
                return {"readable": False, "error": str(error)}
            uncompressed += len(data)
            lines = (leftover + data).split(b"\n")
            leftover = lines.pop()
            for line in lines:
                if not line.strip():
                    continue
                documents += 1
                if sampled < LICENSE_SAMPLE_DOCS:
                    try:
                        meta = json.loads(line).get("metadata") or {}
                        licenses[str(meta.get("license"))] += 1
                        sampled += 1
                    except json.JSONDecodeError:
                        pass
            if decoder.eof:
                break
    return {
        "readable": True,
        "stream_complete": bool(decoder.eof),
        "documents": documents,
        "uncompressed_bytes": uncompressed,
        "license_values_first_docs": dict(licenses.most_common(12)),
        "docs_sampled_for_license": sampled,
    }


def already_recorded(manifest: Path, file: RemoteFile, dest: Path) -> bool:
    if not (manifest.exists() and dest.exists()):
        return False
    for line in manifest.read_text(encoding="utf-8").splitlines():
        record = json.loads(line)
        if record.get("url") == file.url and record.get("bytes") == dest.stat().st_size:
            return True
    return False


def record_for(file: RemoteFile, dest: Path, root: Path, remote_total: int | None) -> dict:
    size = dest.stat().st_size
    truncated = file.byte_limit is not None and (remote_total is None or size < remote_total)
    info = scan(dest)
    return {
        "id": file.source,
        "repo": file.repo,
        "path": file.path,
        "url": file.url,
        # Relative to the repository root, like docs_manifest.jsonl.
        "file": str(dest.relative_to(ROOT)).replace("\\", "/"),
        "bytes": size,
        "sha256": sha256_of(dest),
        "retrieved_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "remote_total_bytes": remote_total,
        "truncated_range": truncated,
        "bundle": file.bundle,
        "declared_license": file.declared_license,
        "license_source": file.license_source,
        **info,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", choices=["1", "2", "all"], default="all")
    parser.add_argument("--dest", type=Path, default=DEFAULT_DEST)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    sys.stdout.reconfigure(encoding="utf-8")

    files = plan(args.bundle)
    total = 0
    for file in files:
        size = file.byte_limit if file.byte_limit is not None else (remote_size(file) or 0)
        total += size
        if args.dry_run:
            print(f"bundle {file.bundle}  {file.repo.split('/')[1]}/{file.path}  {size / 1e6:8.1f} MB{'  (first bytes only)' if file.byte_limit else ''}")
    print(f"{len(files)} files, {total / 1e9:.2f} GB to fetch")
    if args.dry_run:
        return 0

    args.manifest.parent.mkdir(parents=True, exist_ok=True)
    failures = []
    for number, file in enumerate(files, 1):
        dest = destination(args.dest, file)
        label = f"[{number}/{len(files)}] {file.repo.split('/')[1]}/{file.path}"
        if already_recorded(args.manifest, file, dest):
            print(f"{label}: already done, skipped", flush=True)
            continue
        print(f"{label}: fetching", flush=True)
        try:
            remote_total = fetch(file, dest, log=lambda m: print(m, flush=True))
            record = record_for(file, dest, args.dest, remote_total)
        except Exception as error:  # keep going: one failure must not hide the others
            failures.append((label, str(error)))
            print(f"{label}: FAILED: {error}", flush=True)
            continue
        with open(args.manifest, "a", encoding="utf-8") as out:
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
        print(f"    {record['bytes'] / 1e6:.1f} MB, {record.get('documents')} documents, licenses {record.get('license_values_first_docs')}", flush=True)
    print(f"done; {len(failures)} failed")
    for label, error in failures:
        print("  FAILED", label, error)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
