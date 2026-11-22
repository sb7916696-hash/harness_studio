"""The Kaggle package generators (scripts/make_kaggle_*.py): what the bundle excludes, and that the notebook is clean and runnable as text."""
from __future__ import annotations

import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "scripts"))

import make_kaggle_bundle as mb  # noqa: E402
import make_kaggle_notebook as mn  # noqa: E402


def test_bundle_skips_models_tests_benchmarks_and_runs():
    pkg = mb.PKG
    assert not mb.wanted(pkg / "artifacts" / "hf_models" / "gliclass-v4-edge" / "tokenizer.json")
    assert not mb.wanted(pkg / "tests" / "unit" / "test_gliclass_backend.py")
    assert not mb.wanted(pkg / "benchmarks" / "throughput_cpu.json")
    assert not mb.wanted(pkg / "artifacts" / "runs" / "x" / "best" / "config.json")
    assert mb.wanted(pkg / "scenario" / "vocab_more3.py")
    assert mb.wanted(pkg / "tokenizer" / "vocabulary" / "v0" / "tokenizer.json")


def test_notebook_is_clean_valid_and_has_the_packaging_cells(tmp_path):
    out = tmp_path / "n.ipynb"
    mn.main(["--out", str(out)])
    nb = json.loads(out.read_text(encoding="utf-8"))
    assert nb["nbformat"] == 4
    code = ["".join(c["source"]) for c in nb["cells"] if c["cell_type"] == "code"]
    for i, src in enumerate(code, 1):
        compile(src, f"cell {i}", "exec")
        for bad in ("breakpoint(", "pdb", "print('DEBUG", "TODO", "FIXME"):
            assert bad not in src
    assert all(not c.get("outputs") and c.get("execution_count") is None for c in nb["cells"] if c["cell_type"] == "code")
    first = code[0]
    assert "SMOKE = False" in first and "RUN_VCI_M = True" in first
    joined = "\n".join(code)
    assert "vci_s_results.zip" in joined and "vci_m_results.zip" in joined and "'sha256'" in joined and ".manifest.json" in joined
