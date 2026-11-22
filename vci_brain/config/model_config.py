"""
Model configuration for VCI BRAIN (UNIVERSAL-HARNESS).

One dataclass describes a whole decoder-only transformer, so different parameter scales are
different configs, never different code. `param_count` is computed from the config alone, and a
unit test checks it against the real model's parameter count, so documentation and code cannot drift.

The presets are SIZING SKETCHES: the vocabulary is a placeholder until the tokenizer is trained, and
the final design is chosen by held-out evaluation (docs/vci-brain/MODEL_SIZE_SELECTION.md).
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path


@dataclass(frozen=True)
class ModelConfig:
    vocab_size: int = 16384
    n_layers: int = 16
    d_model: int = 256
    n_heads: int = 4
    #: Key/value heads. Equal to n_heads is ordinary multi-head attention; fewer is grouped-query attention.
    n_kv_heads: int = 2
    #: Hidden width of the feed-forward network (for SwiGLU this is the width of each of the two input branches).
    ffn_hidden: int = 704
    max_seq_len: int = 512
    rope_theta: float = 10000.0
    #: Share the input embedding with the output projection (MobileLLM: fewer parameters, small accuracy cost).
    tie_embeddings: bool = True
    #: "rmsnorm" or "layernorm".
    norm: str = "rmsnorm"
    #: "swiglu" or "gelu".
    activation: str = "swiglu"
    #: Positional information: "rope" (rotary) or "learned".
    positional: str = "rope"
    #: Each unique block is executed this many times in a row with the same weights (MobileLLM block-wise
    #: sharing). 1 = no sharing. `n_layers` counts UNIQUE blocks; executed depth is n_layers * block_repeat.
    block_repeat: int = 1
    init_std: float = 0.02
    #: Dropout is 0: these models are far from overfitting a stream of generated data, and it costs speed.
    dropout: float = 0.0
    norm_eps: float = 1e-5

    # ---- validation -------------------------------------------------------------------------

    def __post_init__(self) -> None:
        problems: list[str] = []
        if self.d_model % self.n_heads != 0:
            problems.append(f"d_model {self.d_model} is not divisible by n_heads {self.n_heads}")
        if self.n_heads % self.n_kv_heads != 0:
            problems.append(f"n_heads {self.n_heads} is not divisible by n_kv_heads {self.n_kv_heads}")
        if self.norm not in ("rmsnorm", "layernorm"):
            problems.append(f"unknown norm {self.norm!r}")
        if self.activation not in ("swiglu", "gelu"):
            problems.append(f"unknown activation {self.activation!r}")
        if self.positional not in ("rope", "learned"):
            problems.append(f"unknown positional {self.positional!r}")
        if self.block_repeat < 1:
            problems.append("block_repeat must be at least 1")
        if min(self.vocab_size, self.n_layers, self.d_model, self.n_heads, self.n_kv_heads, self.ffn_hidden, self.max_seq_len) < 1:
            problems.append("sizes must be positive")
        if not problems and self.positional == "rope" and (self.d_model // self.n_heads) % 2 != 0:
            problems.append("rotary embeddings need an even head dimension")
        if problems:
            raise ValueError("invalid ModelConfig: " + "; ".join(problems))

    # ---- derived ----------------------------------------------------------------------------

    @property
    def head_dim(self) -> int:
        return self.d_model // self.n_heads

    @property
    def executed_layers(self) -> int:
        return self.n_layers * self.block_repeat

    def with_changes(self, **changes: object) -> "ModelConfig":
        return replace(self, **changes)

    # ---- parameter count --------------------------------------------------------------------

    def param_breakdown(self) -> dict[str, int]:
        """Parameter counts by part, from the config alone. Shared weights are counted once."""
        d, kv_dim = self.d_model, self.n_kv_heads * self.head_dim
        norm_params = d if self.norm == "rmsnorm" else 2 * d
        attention = d * d + 2 * d * kv_dim + d * d  # q, k, v, o (no biases)
        ffn = (3 if self.activation == "swiglu" else 2) * d * self.ffn_hidden
        per_block = attention + ffn + 2 * norm_params
        out: dict[str, int] = {
            "token_embedding": self.vocab_size * d,
            "blocks": self.n_layers * per_block,
            "final_norm": norm_params,
        }
        if self.positional == "learned":
            out["position_embedding"] = self.max_seq_len * d
        if not self.tie_embeddings:
            out["lm_head"] = self.vocab_size * d
        return out

    def param_count(self) -> int:
        return sum(self.param_breakdown().values())

    # ---- identity and storage ---------------------------------------------------------------

    def to_json(self) -> str:
        return json.dumps(asdict(self), indent=2, sort_keys=True)

    def fingerprint(self) -> str:
        """Short stable hash of the architecture: a checkpoint must be loaded with the same one."""
        return hashlib.sha256(json.dumps(asdict(self), sort_keys=True).encode()).hexdigest()[:12]

    @classmethod
    def from_json(cls, text: str) -> "ModelConfig":
        return cls(**json.loads(text))

    def save(self, path: str | Path) -> None:
        Path(path).write_text(self.to_json(), encoding="utf-8")

    @classmethod
    def load(cls, path: str | Path) -> "ModelConfig":
        return cls.from_json(Path(path).read_text(encoding="utf-8"))


# ---- presets (sizing sketches) -------------------------------------------------------------

PRESETS: dict[str, ModelConfig] = {
    # Fast ablations: small enough to run many seeds on a CPU.
    "vci-xs": ModelConfig(vocab_size=8192, n_layers=12, d_model=192, n_heads=3, n_kv_heads=1, ffn_hidden=512, max_seq_len=512),
    # The sizes this PC can train (deep and thin, grouped-query attention, tied embeddings).
    "vci-s": ModelConfig(vocab_size=16384, n_layers=16, d_model=256, n_heads=4, n_kv_heads=2, ffn_hidden=704, max_seq_len=512),
    "vci-m": ModelConfig(vocab_size=16384, n_layers=16, d_model=448, n_heads=8, n_kv_heads=2, ffn_hidden=1216, max_seq_len=512),
    "vci-l": ModelConfig(vocab_size=16384, n_layers=20, d_model=576, n_heads=9, n_kv_heads=3, ffn_hidden=1536, max_seq_len=512),
    # Designed to answer the prompt's three candidate sizes, NOT trainable on this PC (see TRAINING_COMPUTE_ESTIMATE.md).
    "vci-350m-design": ModelConfig(vocab_size=32768, n_layers=28, d_model=1024, n_heads=16, n_kv_heads=4, ffn_hidden=2816, max_seq_len=1024),
    "vci-600m-design": ModelConfig(vocab_size=32768, n_layers=32, d_model=1280, n_heads=20, n_kv_heads=4, ffn_hidden=3456, max_seq_len=1024),
    "vci-900m-design": ModelConfig(vocab_size=32768, n_layers=36, d_model=1536, n_heads=24, n_kv_heads=6, ffn_hidden=4096, max_seq_len=1024),
}


def preset(name: str) -> ModelConfig:
    try:
        return PRESETS[name]
    except KeyError:
        raise KeyError(f"unknown preset {name!r}; choose from {sorted(PRESETS)}") from None
