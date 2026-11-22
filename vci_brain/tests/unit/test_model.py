"""Unit tests for the VCI BRAIN architecture: configuration, parameter counts, random initialisation,
causality, the KV cache, block sharing, serialisation and a learning smoke test."""
from __future__ import annotations

import json
import math

import pytest
import torch

from vci_brain.config import PRESETS, ModelConfig, preset
from vci_brain.model import VCITransformer, load_checkpoint, save_checkpoint

TINY = ModelConfig(vocab_size=64, n_layers=2, d_model=64, n_heads=4, n_kv_heads=2, ffn_hidden=128, max_seq_len=64)

VARIANTS = {
    "default-gqa-swiglu-rope": TINY,
    "multi-head": TINY.with_changes(n_kv_heads=4),
    "multi-query": TINY.with_changes(n_kv_heads=1),
    "untied": TINY.with_changes(tie_embeddings=False),
    "learned-pos": TINY.with_changes(positional="learned"),
    "layernorm-gelu": TINY.with_changes(norm="layernorm", activation="gelu"),
    "block-shared": TINY.with_changes(block_repeat=2),
    "everything-off": TINY.with_changes(n_kv_heads=4, tie_embeddings=False, positional="learned", norm="layernorm", activation="gelu"),
}


def ids(cfg: ModelConfig, batch: int = 2, length: int = 24, seed: int = 1) -> torch.Tensor:
    g = torch.Generator().manual_seed(seed)
    return torch.randint(0, cfg.vocab_size, (batch, length), generator=g)


# ---- configuration -------------------------------------------------------------------------


def test_invalid_configs_are_rejected_with_the_reason():
    with pytest.raises(ValueError, match="not divisible by n_heads"):
        ModelConfig(d_model=100, n_heads=3, n_kv_heads=1)
    with pytest.raises(ValueError, match="n_kv_heads"):
        ModelConfig(d_model=64, n_heads=4, n_kv_heads=3)
    with pytest.raises(ValueError, match="even head dimension"):
        ModelConfig(d_model=60, n_heads=4, n_kv_heads=2, positional="rope")
    with pytest.raises(ValueError, match="unknown norm"):
        ModelConfig(norm="batchnorm")


def test_config_round_trips_and_has_a_stable_fingerprint(tmp_path):
    cfg = preset("vci-s")
    cfg.save(tmp_path / "c.json")
    assert ModelConfig.load(tmp_path / "c.json") == cfg
    assert cfg.fingerprint() == ModelConfig.from_json(cfg.to_json()).fingerprint()
    assert cfg.fingerprint() != cfg.with_changes(n_layers=17).fingerprint()


# ---- parameter counts: the config's arithmetic must equal the real model ---------------------


@pytest.mark.parametrize("name", list(VARIANTS))
def test_analytic_parameter_count_equals_the_real_count(name):
    cfg = VARIANTS[name]
    assert VCITransformer(cfg).num_parameters() == cfg.param_count()


@pytest.mark.parametrize("name", ["vci-xs", "vci-s", "vci-m", "vci-l"])
def test_trainable_presets_match_their_real_count_and_sizes(name):
    cfg = PRESETS[name]
    real = VCITransformer(cfg).num_parameters()
    assert real == cfg.param_count()
    expected_millions = {"vci-xs": (4, 8), "vci-s": (14, 18), "vci-m": (38, 45), "vci-l": (76, 84)}[name]
    assert expected_millions[0] <= real / 1e6 <= expected_millions[1], real


def test_design_presets_land_near_the_three_required_candidate_sizes():
    # Counted from the config only: instantiating 900M parameters is not needed to know the count.
    for name, (low, high) in {"vci-350m-design": (330, 370), "vci-600m-design": (570, 630), "vci-900m-design": (880, 960)}.items():
        assert low <= PRESETS[name].param_count() / 1e6 <= high, name


def test_breakdown_sums_to_total_and_tying_removes_the_head():
    cfg = TINY
    assert sum(cfg.param_breakdown().values()) == cfg.param_count()
    untied = cfg.with_changes(tie_embeddings=False)
    assert untied.param_count() - cfg.param_count() == cfg.vocab_size * cfg.d_model


def test_block_sharing_adds_depth_without_parameters():
    shared = TINY.with_changes(block_repeat=2)
    assert shared.param_count() == TINY.param_count()
    assert shared.executed_layers == 2 * TINY.n_layers
    out = VCITransformer(shared)(ids(shared))
    assert len(out.past) == shared.executed_layers


# ---- random initialisation -----------------------------------------------------------------


def test_same_seed_same_weights_different_seed_different_weights():
    a, b, c = VCITransformer(TINY, seed=7), VCITransformer(TINY, seed=7), VCITransformer(TINY, seed=8)
    assert all(torch.equal(x, y) for x, y in zip(a.state_dict().values(), b.state_dict().values()))
    assert not torch.equal(a.tok_emb.weight, c.tok_emb.weight)


def test_building_a_model_does_not_touch_the_global_random_state():
    torch.manual_seed(123)
    expected = torch.rand(3)
    torch.manual_seed(123)
    VCITransformer(TINY, seed=5)
    assert torch.equal(torch.rand(3), expected)


def test_weights_start_random_with_the_configured_scale():
    model = VCITransformer(PRESETS["vci-s"], seed=0)
    std = model.tok_emb.weight.std().item()
    assert abs(std - 0.02) < 0.002
    assert abs(model.tok_emb.weight.mean().item()) < 0.002
    # Residual output projections are scaled down by sqrt(2 * depth).
    expected = 0.02 / math.sqrt(2 * model.cfg.executed_layers)
    assert abs(model.blocks[0].attn.o_proj.weight.std().item() - expected) < expected * 0.1
    # Norm gains start at one.
    assert torch.all(model.final_norm.weight == 1)


def test_an_untrained_model_predicts_near_uniformly():
    # With random weights the loss must sit close to ln(vocab): a model that started ahead would
    # mean something other than random initialisation was loaded.
    cfg = PRESETS["vci-s"]
    model = VCITransformer(cfg, seed=0)
    x = ids(cfg, batch=4, length=65)
    # Next-token targets: the model sees x[:-1] and must predict x[1:]. (Using the inputs themselves as
    # targets would let tied embeddings 'predict' the current token and start well below ln(vocab).)
    loss = model(x[:, :-1], targets=x[:, 1:]).loss.item()
    assert abs(loss - math.log(cfg.vocab_size)) < 0.3, loss


# ---- behaviour -----------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["default-gqa-swiglu-rope", "learned-pos", "block-shared"])
def test_the_model_is_causal(name):
    cfg = VARIANTS[name]
    model = VCITransformer(cfg).eval()
    a = ids(cfg, length=20)
    b = a.clone()
    b[:, 12:] = (b[:, 12:] + 1) % cfg.vocab_size  # change only the future
    with torch.no_grad():
        la, lb = model(a).logits, model(b).logits
    assert torch.allclose(la[:, :12], lb[:, :12], atol=1e-5)
    assert not torch.allclose(la[:, 12:], lb[:, 12:], atol=1e-5)


@pytest.mark.parametrize("name", ["default-gqa-swiglu-rope", "multi-query", "learned-pos", "layernorm-gelu", "block-shared"])
def test_incremental_decoding_with_the_cache_matches_a_full_forward(name):
    cfg = VARIANTS[name]
    model = VCITransformer(cfg).eval()
    x = ids(cfg, length=18)
    with torch.no_grad():
        full = model(x).logits
        # Prefill 7 tokens, then one at a time.
        out = model(x[:, :7])
        pieces, past = [out.logits], out.past
        for t in range(7, 12):
            out = model(x[:, t : t + 1], past=past)
            pieces.append(out.logits)
            past = out.past
        # Then a chunk of several new tokens after a cache (the masked path).
        out = model(x[:, 12:], past=past)
        pieces.append(out.logits)
    assert torch.allclose(torch.cat(pieces, dim=1), full, atol=1e-4)


def test_a_sequence_longer_than_the_context_is_refused():
    with pytest.raises(ValueError, match="exceeds max_seq_len"):
        VCITransformer(TINY)(ids(TINY, length=65))


def test_masked_targets_are_not_learned_from_and_a_fully_masked_batch_is_not_nan():
    model = VCITransformer(TINY).eval()
    x = ids(TINY, length=16)
    full = model(x, targets=x).loss
    masked_targets = x.clone()
    masked_targets[:, :8] = -100
    half = model(x, targets=masked_targets).loss
    manual = torch.nn.functional.cross_entropy(model(x).logits[:, 8:].reshape(-1, TINY.vocab_size), x[:, 8:].reshape(-1))
    assert torch.allclose(half, manual, atol=1e-6) and not torch.allclose(half, full)
    none = model(x, targets=torch.full_like(x, -100)).loss
    assert torch.isfinite(none) and none.item() == 0.0


def test_greedy_generation_with_the_cache_equals_greedy_without_it():
    model = VCITransformer(TINY).eval()
    prompt = ids(TINY, batch=1, length=6)
    cached = model.generate_greedy(prompt, max_new_tokens=10)
    tokens = prompt
    with torch.no_grad():
        for _ in range(10):
            tokens = torch.cat((tokens, model(tokens).logits[:, -1].argmax(-1, keepdim=True)), dim=1)
    assert torch.equal(cached, tokens)


# ---- learning ------------------------------------------------------------------------------


def test_the_model_learns_a_batch_it_is_trained_on():
    """A smoke test that gradients flow and the optimiser works: memorising one small batch must cut
    the loss from about ln(64) to well under half of it."""
    torch.manual_seed(0)
    model = VCITransformer(TINY, seed=0)
    x = ids(TINY, batch=4, length=32, seed=3)
    optimiser = torch.optim.AdamW(model.parameters(), lr=3e-3, weight_decay=0.0)
    first = None
    for _ in range(120):
        loss = model(x[:, :-1], targets=x[:, 1:]).loss
        first = loss.item() if first is None else first
        optimiser.zero_grad()
        loss.backward()
        optimiser.step()
    assert first == pytest.approx(math.log(TINY.vocab_size), abs=0.3)
    assert loss.item() < first * 0.5, (first, loss.item())


# ---- serialisation -------------------------------------------------------------------------


def test_a_checkpoint_round_trips_exactly_and_records_how_it_was_made(tmp_path):
    model = VCITransformer(TINY, seed=11).eval()
    x = ids(TINY)
    save_checkpoint(model, tmp_path / "ckpt", extra={"note": "unit test"})
    loaded = load_checkpoint(tmp_path / "ckpt").eval()
    with torch.no_grad():
        assert torch.equal(model(x).logits, loaded(x).logits)
    meta = json.loads((tmp_path / "ckpt" / "metadata.json").read_text())
    assert meta["seed"] == 11 and meta["parameters"] == model.num_parameters() and meta["note"] == "unit test"
    assert meta["config_fingerprint"] == TINY.fingerprint()


def test_a_checkpoint_directory_never_mixes_architectures_and_tampering_is_caught(tmp_path):
    save_checkpoint(VCITransformer(TINY), tmp_path / "ckpt")
    with pytest.raises(ValueError, match="different architecture"):
        save_checkpoint(VCITransformer(TINY.with_changes(n_layers=3)), tmp_path / "ckpt")
    TINY.with_changes(n_layers=3).save(tmp_path / "ckpt" / "config.json")
    with pytest.raises(ValueError, match="does not match"):
        load_checkpoint(tmp_path / "ckpt")
