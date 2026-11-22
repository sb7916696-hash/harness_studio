"""The tokenizer training sample must follow the mix it claims to follow, including for a source made of a
few huge documents (the first version drew 3 of 671 books and delivered 0.2% instead of 4%)."""
from __future__ import annotations

import gzip
import json

from vci_brain.tokenizer.train_tokenizer import DOC_CAP, V0_MIX, sample_corpus


def write_source(clean_dir, source, docs):
    directory = clean_dir / source
    directory.mkdir(parents=True)
    with gzip.open(directory / "a.jsonl.gz", "wt", encoding="utf-8") as out:
        for i, text in enumerate(docs):
            out.write(json.dumps({"id": f"{source}#{i}", "text": text, "split": "validation" if i % 100 == 99 else "train"}) + "\n")
    return sum(len(t) for t in docs)


def test_the_sample_meets_the_intended_mix_for_long_and_short_documents(tmp_path):
    clean = tmp_path / "clean"
    long_docs = [("word " * 60_000) + str(i) for i in range(300)]          # 300 documents of 300k characters (books)
    short_docs = [f"a short stack exchange style answer number {i} " * 6 for i in range(30_000)]  # many small ones
    chars = {"project_gutenberg": write_source(clean, "project_gutenberg", long_docs), "stackexchange": write_source(clean, "stackexchange", short_docs)}
    report = tmp_path / "report.json"
    report.write_text(json.dumps({"per_source": {k: {"stats": {"chars_kept": v}} for k, v in chars.items()}}))
    budget = 6_000_000
    texts, manifest = sample_corpus(budget, seed=3, clean_dir=clean, report_path=report, include_seed=False)
    for source in ("project_gutenberg", "stackexchange"):
        wanted = budget * V0_MIX[source]
        got = manifest["per_source"][source]["chars"]
        assert 0.85 * wanted <= got <= 1.35 * wanted, (source, wanted, got)
    assert max(len(t) for t in texts) <= DOC_CAP
    assert manifest["per_source"]["project_gutenberg"]["documents"] > 10  # many books, not three


def test_the_sample_is_reproducible_and_never_draws_the_validation_split(tmp_path):
    clean = tmp_path / "clean"
    docs = [f"document number {i} " * 30 for i in range(2000)]
    write_source(clean, "stackexchange", docs)
    report = tmp_path / "r.json"
    report.write_text(json.dumps({"per_source": {"stackexchange": {"stats": {"chars_kept": sum(len(d) for d in docs)}}}}))
    a = sample_corpus(2_000_000, seed=5, clean_dir=clean, report_path=report, include_seed=False)
    b = sample_corpus(2_000_000, seed=5, clean_dir=clean, report_path=report, include_seed=False)
    assert a[0] == b[0] and a[1]["document_ids_sha256"] == b[1]["document_ids_sha256"]
    validation_ids = {f"stackexchange#{i}" for i in range(99, 2000, 100)}
    used = {text for text in a[0]}
    assert not used & {docs[int(i.split('#')[1])][:DOC_CAP] for i in validation_ids}


def test_a_source_that_is_smaller_than_its_budget_is_taken_whole_without_looping(tmp_path):
    clean = tmp_path / "clean"
    docs = [f"tiny document {i} " * 20 for i in range(50)]
    total = write_source(clean, "project_gutenberg", docs)
    report = tmp_path / "r.json"
    report.write_text(json.dumps({"per_source": {"project_gutenberg": {"stats": {"chars_kept": total}}}}))
    _, manifest = sample_corpus(500_000_000, seed=1, clean_dir=clean, report_path=report, include_seed=False)
    taken = manifest["per_source"]["project_gutenberg"]
    assert taken["documents"] == 50 and taken["chars"] < taken["budget_chars"]
