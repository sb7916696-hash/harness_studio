"""Causal self-attention with grouped-query attention (GQA), rotary positions and a KV cache."""
from __future__ import annotations

import torch
import torch.nn.functional as F
from torch import nn

from vci_brain.model.embeddings import apply_rope

#: What a layer remembers between decoding steps: keys and values, (batch, kv_heads, time, head_dim).
KVCache = tuple[torch.Tensor, torch.Tensor]


class CausalSelfAttention(nn.Module):
    def __init__(self, d_model: int, n_heads: int, n_kv_heads: int) -> None:
        super().__init__()
        self.n_heads, self.n_kv_heads = n_heads, n_kv_heads
        self.head_dim = d_model // n_heads
        self.q_proj = nn.Linear(d_model, n_heads * self.head_dim, bias=False)
        self.k_proj = nn.Linear(d_model, n_kv_heads * self.head_dim, bias=False)
        self.v_proj = nn.Linear(d_model, n_kv_heads * self.head_dim, bias=False)
        self.o_proj = nn.Linear(n_heads * self.head_dim, d_model, bias=False)

    def forward(
        self,
        x: torch.Tensor,
        rope: tuple[torch.Tensor, torch.Tensor] | None,
        past: KVCache | None = None,
    ) -> tuple[torch.Tensor, KVCache]:
        batch, length, _ = x.shape
        q = self.q_proj(x).view(batch, length, self.n_heads, self.head_dim).transpose(1, 2)
        k = self.k_proj(x).view(batch, length, self.n_kv_heads, self.head_dim).transpose(1, 2)
        v = self.v_proj(x).view(batch, length, self.n_kv_heads, self.head_dim).transpose(1, 2)
        if rope is not None:
            cos, sin = rope
            q, k = apply_rope(q, cos, sin), apply_rope(k, cos, sin)
        if past is not None:
            k = torch.cat((past[0], k), dim=2)
            v = torch.cat((past[1], v), dim=2)
        present: KVCache = (k, v)
        total = k.shape[2]

        # Each key/value head serves a group of query heads.
        group = self.n_heads // self.n_kv_heads
        if group > 1:
            k = k.unsqueeze(2).expand(batch, self.n_kv_heads, group, total, self.head_dim).reshape(batch, self.n_heads, total, self.head_dim)
            v = v.unsqueeze(2).expand(batch, self.n_kv_heads, group, total, self.head_dim).reshape(batch, self.n_heads, total, self.head_dim)

        if past is None:
            out = F.scaled_dot_product_attention(q, k, v, is_causal=True)
        elif length == 1:
            out = F.scaled_dot_product_attention(q, k, v)  # the one new token may see everything before it
        else:
            # Several new tokens after a cache: token i sees the cache plus new tokens up to itself.
            mask = torch.ones(length, total, dtype=torch.bool, device=x.device).tril(diagonal=total - length)
            out = F.scaled_dot_product_attention(q, k, v, attn_mask=mask)
        out = out.transpose(1, 2).contiguous().view(batch, length, self.n_heads * self.head_dim)
        return self.o_proj(out), present
