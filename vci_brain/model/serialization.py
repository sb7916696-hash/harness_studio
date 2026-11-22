"""Saving and loading this project's OWN checkpoints (safetensors weights + config + metadata)."""
from __future__ import annotations

import json
import platform
import sys
import time
from pathlib import Path

import torch
from safetensors.torch import load_file, save_file

from vci_brain.config.model_config import ModelConfig
from vci_brain.model.transformer import VCITransformer


def save_checkpoint(model: VCITransformer, directory: str | Path, extra: dict | None = None) -> Path:
    """Writes weights.safetensors, config.json and metadata.json. Never overwrites a different architecture."""
    path = Path(directory)
    path.mkdir(parents=True, exist_ok=True)
    config_file = path / "config.json"
    if config_file.exists() and ModelConfig.load(config_file).fingerprint() != model.cfg.fingerprint():
        raise ValueError(f"{path} already holds a different architecture; use a new directory")
    save_file({k: v.detach().cpu().contiguous() for k, v in model.state_dict().items()}, str(path / "weights.safetensors"))
    model.cfg.save(config_file)
    metadata = {
        "seed": model.seed,
        "parameters": model.num_parameters(),
        "config_fingerprint": model.cfg.fingerprint(),
        "torch": torch.__version__,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        **(extra or {}),
    }
    (path / "metadata.json").write_text(json.dumps(metadata, indent=2, sort_keys=True), encoding="utf-8")
    return path


def load_checkpoint(directory: str | Path) -> VCITransformer:
    """Rebuilds the architecture from config.json and loads the saved weights; the fingerprint must match."""
    path = Path(directory)
    cfg = ModelConfig.load(path / "config.json")
    metadata = json.loads((path / "metadata.json").read_text(encoding="utf-8"))
    if metadata.get("config_fingerprint") != cfg.fingerprint():
        raise ValueError("config.json does not match the checkpoint it was saved with")
    model = VCITransformer(cfg, seed=int(metadata.get("seed", 0)))
    model.load_state_dict(load_file(str(path / "weights.safetensors")), strict=True)
    return model
