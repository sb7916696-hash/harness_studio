"""The audit must find what it is meant to find: a planted secret, a leaked email and a broken invariant."""
from __future__ import annotations

import gzip
import json

from vci_brain.data.cleaning.audit import entropy, looks_like_credential, run


def write_shard(directory, name, records):
    directory.mkdir(parents=True, exist_ok=True)
    with gzip.open(directory / name, "wt", encoding="utf-8") as out:
        for r in records:
            out.write(json.dumps(r) + "\n")


def record(doc_id, text, license="MIT", split="train", share_alike=False):
    return {"id": doc_id, "source": "x", "license": license, "license_original": license, "share_alike": share_alike, "bundle": 1, "text": text, "split": split}


def test_entropy_separates_random_looking_strings_from_words():
    assert entropy("aaaaaaaa") == 0
    assert not looks_like_credential("configuration_management_service_handler")  # words, no digits
    assert not looks_like_credential("0123456789abcdef0123456789abcdef")  # a hex hash tops out at 4 bits
    assert looks_like_credential("k9Zx2Qw7Er5Ty3Ui1Op8As6Df4Gh0Jl")


def test_a_clean_corpus_has_no_findings(tmp_path):
    write_shard(tmp_path / "wikipedia", "a.jsonl.gz", [record("a#1", "Plain prose about the build. Contact <EMAIL> for help."), record("a#2", "More prose.", "CC-BY-SA-4.0", "validation", True)])
    report = run(1, tmp_path)
    t = report["totals"]
    assert t["documents"] == 2 and t["share_alike_documents"] == 1 and t["split_validation"] == 1
    assert not [k for k in t if k.startswith(("invariant_", "residual_"))] and report["invariant_duplicate_ids"] == 0
    assert t.get("high_entropy_tokens", 0) == 0


def test_the_audit_finds_a_planted_secret_a_leaked_email_and_broken_invariants(tmp_path):
    leaked = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
    write_shard(tmp_path / "github_archive", "b.jsonl.gz", [
        record("b#1", f"the token is {leaked} and mail bob@mailhost.io"),
        record("b#2", "ok text", license="UNKNOWN"),
        record("b#3", "   "),
        record("b#3", "duplicate id"),
        record("b#5", "has an odd split", split="weird"),
        record("b#6", "the key is k9Zx2Qw7Er5Ty3Ui1Op8As6Df4Gh0Jl here"),
    ])
    t = run(1, tmp_path)
    totals, report = t["totals"], t
    assert totals["residual_github_token"] == 1 and totals["residual_email"] == 1
    assert totals["invariant_unknown_license"] == 1 and totals["invariant_empty_text"] == 1 and totals["invariant_bad_split"] == 1
    assert report["invariant_duplicate_ids"] == 1
    assert totals["high_entropy_tokens"] >= 1
    assert leaked not in json.dumps(report)  # the report has counts, never the value
