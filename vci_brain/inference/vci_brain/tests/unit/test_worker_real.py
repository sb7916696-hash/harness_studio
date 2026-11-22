"""Optional end-to-end test with the real placeholder model; skipped when its folder is absent."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
MODEL = REPO / "vci_brain" / "artifacts" / "hf_models" / "qwen2.5-0.5b-instruct"


@pytest.mark.skipif(not (MODEL / "model.safetensors").exists(), reason="placeholder model not downloaded")
def test_hf_llm_worker_answers_a_valid_resolved_decision():
    req = {"id": "1", "op": "decide", "task": "route", "request": "Fix the login bug in auth.ts", "state": {"limits": {}},
           "candidates": [{"app": "opencode", "state": "connected", "via": "cli_headless", "tier": "strong"}]}
    inp = b"".join(json.dumps(r).encode() + b"\n" for r in (req, {"id": "2", "op": "shutdown"}))
    p = subprocess.run([sys.executable, "-m", "vci_brain.inference.worker", "--backend", "hf-llm", "--threads", "4"], input=inp, capture_output=True, cwd=REPO, timeout=600)
    out = [json.loads(x) for x in p.stdout.splitlines()]
    assert out[0]["op"] == "ready" and out[1]["ok"] and out[1]["decision"]["kind"] == "route"
