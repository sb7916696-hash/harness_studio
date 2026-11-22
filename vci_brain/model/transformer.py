"""The VCI BRAIN decoder-only transformer.

Created ONLY from a `ModelConfig` and a seed: weights start random (normal, std `init_std`) and there
is no code path here that reads pretrained weights. `load_checkpoint` (serialization.py) restores
this project's own saved weights, which is a different thing.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn.functional as F
from torch import nn

from vci_brain.config.model_config import ModelConfig
from vci_brain.model.attention import CausalSelfAttention, KVCache
from vci_brain.model.embeddings import RotaryEmbedding
from vci_brain.model.feed_forward import make_ffn
from vci_brain.model.normalization import make_norm


@dataclass
class ModelOutput:
    logits: torch.Tensor
    #: Mean cross-entropy over the target positions, when targets were given.
    loss: torch.Tensor | None
    #: Final-norm hidden states (batch, time, d_model): what auxiliary heads would read.
    hidden: torch.Tensor
    #: One cache entry per EXECUTED layer, for incremental decoding.
    past: list[KVCache]


class Block(nn.Module):
    def __init__(self, cfg: ModelConfig) -> None:
        super().__init__()
        self.attn_norm = make_norm(cfg.norm, cfg.d_model, cfg.norm_eps)
        self.attn = CausalSelfAttention(cfg.d_model, cfg.n_heads, cfg.n_kv_heads)
        self.ffn_norm = make_norm(cfg.norm, cfg.d_model, cfg.norm_eps)
        self.ffn = make_ffn(cfg.activation, cfg.d_model, cfg.ffn_hidden)

    def forward(self, x: torch.Tensor, rope: tuple[torch.Tensor, torch.Tensor] | None, past: KVCache | None) -> tuple[torch.Tensor, KVCache]:
        attended, present = self.attn(self.attn_norm(x), rope, past)
        x = x + attended
        return x + self.ffn(self.ffn_norm(x)), present


class VCITransformer(nn.Module):
    def __init__(self, cfg: ModelConfig, seed: int = 0) -> None:
        super().__init__()
        self.cfg = cfg
        self.seed = seed
        # PyTorch's layer constructors draw from the global random generator before `_init_weights`
        # overwrites their weights. Forking the state keeps construction from disturbing whatever
        # random sequence the caller (a data shuffler, a trainer) is in the middle of.
        with torch.random.fork_rng(devices=[]):
            self.tok_emb = nn.Embedding(cfg.vocab_size, cfg.d_model)
            self.pos_emb = nn.Embedding(cfg.max_seq_len, cfg.d_model) if cfg.positional == "learned" else None
            self.rope = RotaryEmbedding(cfg.head_dim, cfg.max_seq_len, cfg.rope_theta) if cfg.positional == "rope" else None
            self.blocks = nn.ModuleList(Block(cfg) for _ in range(cfg.n_layers))
            self.final_norm = make_norm(cfg.norm, cfg.d_model, cfg.norm_eps)
            self.lm_head = None if cfg.tie_embeddings else nn.Linear(cfg.d_model, cfg.vocab_size, bias=False)
            self._init_weights(seed)

    # ---- initialisation -----------------------------------------------------------------------

    def _init_weights(self, seed: int) -> None:
        """Random initialisation with a private generator, so it is reproducible and global RNG state is untouched."""
        generator = torch.Generator().manual_seed(seed)
        std = self.cfg.init_std
        # Output projections of residual branches are scaled down so the residual stream doesn't grow with depth.
        residual_std = std / math.sqrt(2 * self.cfg.executed_layers)
        for name, param in self.named_parameters():
            if param.dim() >= 2:  # matrices and embeddings
                scale = residual_std if name.endswith(("o_proj.weight", "down_proj.weight")) else std
                with torch.no_grad():
                    param.copy_(torch.randn(param.shape, generator=generator) * scale)
            elif name.endswith("bias"):
                nn.init.zeros_(param)
            else:  # norm gains
                nn.init.ones_(param)

    # ---- forward ------------------------------------------------------------------------------

    def forward(self, input_ids: torch.Tensor, targets: torch.Tensor | None = None, past: list[KVCache] | None = None) -> ModelOutput:
        batch, length = input_ids.shape
        offset = past[0][0].shape[2] if past else 0
        if offset + length > self.cfg.max_seq_len:
            raise ValueError(f"sequence of {offset + length} tokens exceeds max_seq_len {self.cfg.max_seq_len}")
        x = self.tok_emb(input_ids)
        if self.pos_emb is not None:
            x = x + self.pos_emb(torch.arange(offset, offset + length, device=input_ids.device))
        rope = self.rope(offset, length) if self.rope is not None else None

        presents: list[KVCache] = []
        layer = 0
        for block in self.blocks:
            for _ in range(self.cfg.block_repeat):  # shared weights, executed repeatedly
                x, present = block(x, rope, past[layer] if past else None)
                presents.append(present)
                layer += 1
        hidden = self.final_norm(x)
        logits = F.linear(hidden, self.tok_emb.weight) if self.lm_head is None else self.lm_head(hidden)

        loss = None
        if targets is not None:
            # -100 marks positions that are not learned from (for example the prompt in instruction training).
            if bool((targets != -100).any()):
                loss = F.cross_entropy(logits.reshape(-1, self.cfg.vocab_size), targets.reshape(-1), ignore_index=-100)
            else:
                # Every position masked: a mean over nothing would be NaN and poison the optimiser.
                loss = logits.sum() * 0.0
        return ModelOutput(logits=logits, loss=loss, hidden=hidden, past=presents)

    # ---- inspection ---------------------------------------------------------------------------

    def num_parameters(self) -> int:
        """Counted from the real tensors; shared (tied) tensors count once."""
        return sum(p.numel() for p in self.parameters())

    @torch.no_grad()
    def generate_greedy(self, input_ids: torch.Tensor, max_new_tokens: int, eos_id: int | None = None) -> torch.Tensor:
        """Plain greedy decoding with the KV cache (the constrained decoder lives in inference/)."""
        out = self(input_ids)
        past, tokens = out.past, input_ids
        for _ in range(max_new_tokens):
            next_token = out.logits[:, -1].argmax(dim=-1, keepdim=True)
            tokens = torch.cat((tokens, next_token), dim=1)
            if eos_id is not None and bool((next_token == eos_id).all()):
                break
            out = self(next_token, past=past)
            past = out.past
        return tokens
