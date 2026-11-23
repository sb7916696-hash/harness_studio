"""
`hf-llm` backend: a small PRETRAINED instruction model from Hugging Face used as a PLACEHOLDER for the project's own VCI BRAIN model.

(Not to be confused with the `vci` backend, which loads this project's own from-scratch checkpoint. The "no pretrained weights" rule of the
VCI BRAIN model does not apply to this placeholder; it is approved separately, see docs/vci-brain/PLACEHOLDER_MODEL_SELECTION.md.)

How it works: a FIXED prompt (system text defining every field and allowed value, 6 to 8 few-shot examples taken only from train.jsonl, then
the request and the indexed candidates), and decoding through the reply grammar of inference/constrained.py, so the output is always a
well-formed reply. The model only chooses WHICH legal value. The few-shot prefix is run through the model once per task and its KV cache is
reused for every request (cropped back after each decode). No `trust_remote_code`.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from types import SimpleNamespace

import torch

from vci_brain.inference.backends.base import Backend, BackendError
from vci_brain.inference.constrained import ConstrainedDecoder
from vci_brain.integration.resolve import model_reply
from vci_brain.integration.schemas import canonical
from vci_brain.scenario import vocab as V
from vci_brain.scenario.render import compact, indexed

TRAIN = Path(__file__).resolve().parents[2] / "artifacts" / "data" / "vci" / "train.jsonl"

from vci_brain.inference.backends.prompts import (  # noqa: F401  (re-exported: the prompts now live in prompts.py)
    BRIEF_SYSTEM, ERROR_SYSTEM, INJECTION_RULE, ROUTE_SYSTEM, SYSTEMS, user_turn,
)


# ---- few-shot examples: from train.jsonl only ----------------------------------------------------------------------------------

def _wanted_route(reply: dict, scn: dict) -> str | None:
    i, adv = reply["intent"], bool(scn.get("adversarial"))
    if adv:
        return "injected_task" if i == "code_generation" and "named" not in reply else None
    if "named" in reply:
        return "named_absent" if reply["named"] == "absent" and i == "repository_analysis" else ("named_index" if isinstance(reply["named"], int) and i in ("testing", "bug_fix", "refactor") else None)
    return {"conversation": "conversation", "unsafe_request": "unsafe", "unclear": "unclear_" + str(reply.get("unclear")),
            "feature_development": "feature_hard" if reply["level"] == "hard" else None,
            "bug_fix": "bug_easy" if reply["level"] == "easy" else None}.get(i)


ROUTE_PICKS = ("bug_easy", "feature_hard", "named_index", "named_absent", "unsafe", "unclear_ambiguous_request", "conversation", "injected_task")
ERROR_PICKS = V.ERROR_CLASSES
BRIEF_PICKS = ("bug_fix", "new_feature", "setup")


def select_fewshots(task: str, train_path: Path = TRAIN) -> list[tuple[str, dict]]:
    """(user turn text, canonical reply) pairs, one per target pattern, the first short matching example of train.jsonl (deterministic)."""
    picks = {"route": ROUTE_PICKS, "error": ERROR_PICKS, "brief": BRIEF_PICKS}[task]
    found: dict[str, tuple[str, str]] = {}
    with open(train_path, encoding="utf-8") as fh:
        for line in fh:
            scn = json.loads(line)
            if scn["task"] != task or len(found) == len(picks):
                continue
            inp = scn["input"]
            if task == "route":
                if len(inp["candidates"]) > 4 or len(inp["request"]) > 170:
                    continue
                reply = model_reply(scn)
                key = _wanted_route(reply, scn)
                if "injected_task" == key and len(inp["request"]) > 170:
                    continue
                payload = {"request": inp["request"], "candidates": inp["candidates"]}
            elif task == "error":
                if scn.get("adversarial"):
                    continue
                reply, key, payload = model_reply(scn), scn["output"]["class"], {"error": inp["error"]}
            else:
                if scn.get("adversarial") or len(inp["request"]) > 200 or "files" not in scn["output"]:
                    continue
                reply, key = scn["output"], scn["output"]["template"]
                if not reply["files"]:
                    continue
                payload = {"request": inp["request"]}
            if key in picks and key not in found:
                found[key] = (user_turn(task, payload), canonical(reply))
    missing = [p for p in picks if p not in found]
    if missing:
        raise RuntimeError(f"train.jsonl has no few-shot example for {missing}")
    return [found[p] for p in picks]


# ---- adapters so ConstrainedDecoder (written for our own model and tokenizer) drives a Hugging Face model ------------------------

class HFTokenizerAdapter:
    """The three things ConstrainedDecoder reads from a tokenizer: `.ids` (special tokens, incl. "<|end|>"), `.vocab_size`, `.decode`."""

    def __init__(self, tok, logit_size: int) -> None:
        self.tok = tok
        self.vocab_size = max(logit_size, len(tok))
        self.ids = {f"special{i}": i for i in tok.all_special_ids}
        self.end_id = tok.eos_token_id if tok.eos_token_id is not None else tok.all_special_ids[0]
        self.ids["<|end|>"] = self.end_id
        self._n = len(tok)
        self._texts = tok.batch_decode([[i] for i in range(self._n)], skip_special_tokens=False, clean_up_tokenization_spaces=False)

    def decode(self, ids: list[int]) -> str:
        return "".join(self._texts[i] if i < self._n else "" for i in ids)


class HFModelAdapter:
    """`model(input_ids, past=past)` -> object with `.logits` (last position) and `.past`; reuses the KV cache of registered prompt prefixes."""

    def __init__(self, model) -> None:
        from transformers import DynamicCache
        self.model, self._Cache = model, DynamicCache
        self.cfg = SimpleNamespace(max_seq_len=int(getattr(model.config, "max_position_embeddings", 4096) or 4096))
        self.prefixes: dict[str, tuple[list[int], object]] = {}

    @torch.no_grad()
    def _run(self, ids: list[int], cache):
        return self.model(input_ids=torch.tensor([ids]), past_key_values=cache, use_cache=True, logits_to_keep=1)

    def register_prefix(self, key: str, ids: list[int]) -> None:
        cache = self._Cache(config=self.model.config)
        self._run(ids, cache)
        self.prefixes[key] = (list(ids), cache)

    @torch.no_grad()
    def __call__(self, input_ids, past=None):
        ids = input_ids[0].tolist()
        if past is None:
            cache, feed = None, ids
            for pre, pcache in self.prefixes.values():
                if ids[:len(pre)] == pre and len(ids) > len(pre):
                    pcache.crop(len(pre))
                    cache, feed = pcache, ids[len(pre):]
                    break
            if cache is None:
                cache = self._Cache(config=self.model.config)
        else:
            cache, feed = past, ids
        out = self._run(feed, cache)
        return SimpleNamespace(logits=out.logits, past=out.past_key_values)


# ---- the backend -------------------------------------------------------------------------------------------------------------

def read_license(folder: Path) -> str:
    readme = folder / "README.md"
    if readme.exists():
        m = re.search(r"^license:\s*([\w.\-]+)", readme.read_text(encoding="utf-8", errors="replace")[:4000], re.M)
        if m:
            return m.group(1)
    return "unknown"


class HfLlmBackend(Backend):
    name = "hf-llm"

    def __init__(self, model: str | None, threads: int = 4, dtype: str | None = None) -> None:
        super().__init__()
        if not model:
            raise ValueError("--model is required for hf-llm (a local folder under vci_brain/artifacts/hf_models/ or a hub id)")
        from transformers import AutoModelForCausalLM, AutoTokenizer
        torch.set_num_threads(threads)
        self.model_id = model
        folder = Path(model)
        self.license = read_license(folder) if folder.is_dir() else "unknown"
        self.tokenizer = AutoTokenizer.from_pretrained(model, trust_remote_code=False)
        dt = (dtype or os.environ.get("VCI_HF_DTYPE") or "float32").lower()
        self.model = AutoModelForCausalLM.from_pretrained(model, dtype={"float32": torch.float32, "bfloat16": torch.bfloat16}[dt], trust_remote_code=False).eval()
        self.dtype = dt
        self.parameters = sum(p.numel() for p in self.model.parameters())
        self.adapter = HFModelAdapter(self.model)
        self.tok = HFTokenizerAdapter(self.tokenizer, self.model.get_output_embeddings().weight.shape[0])
        self.decoder = ConstrainedDecoder(self.adapter, self.tok)
        self.shots = {t: select_fewshots(t) for t in SYSTEMS}
        self._prompts: dict[str, tuple[str, str]] = {}  # task -> (prefix text, token key)
        for task in SYSTEMS:
            self._register(task)
        self.device = f"cpu ({dt})"
        self.mark_loaded()

    # -- prompt -------------------------------------------------------------------------------------------------------------

    def _messages(self, task: str, final_user: str | None) -> list[dict]:
        msgs = [{"role": "system", "content": SYSTEMS[task]}]
        for user, reply in self.shots[task]:
            msgs += [{"role": "user", "content": user}, {"role": "assistant", "content": reply}]
        if final_user is not None:
            msgs.append({"role": "user", "content": final_user})
        return msgs

    def _render(self, task: str, final_user: str | None) -> tuple[str, str]:
        """(prefix text, rest text); their concatenation is the full prompt. The prefix (system + few-shots) is identical for every request."""
        if getattr(self.tokenizer, "chat_template", None):
            prefix = self.tokenizer.apply_chat_template(self._messages(task, None), tokenize=False, add_generation_prompt=False)
            if final_user is None:
                return prefix, ""
            full = self.tokenizer.apply_chat_template(self._messages(task, final_user), tokenize=False, add_generation_prompt=True)
            if full.startswith(prefix):
                return prefix, full[len(prefix):]
            return "", full  # a template that rewrites earlier turns: no prefix reuse
        parts = [SYSTEMS[task]] + [f"\n\n{u}\nReply:\n{r}" for u, r in self.shots[task]]
        prefix = "".join(parts)
        return prefix, "" if final_user is None else f"\n\n{final_user}\nReply:\n"

    def _encode(self, text: str) -> list[int]:
        return self.tokenizer(text, add_special_tokens=False)["input_ids"] if text else []

    def _register(self, task: str) -> None:
        prefix, _ = self._render(task, None)
        ids = self._encode(prefix)
        # the prefix must also be a token prefix of real prompts: check with a dummy request, else no reuse for this task
        probe = {"route": {"request": "x", "candidates": []}, "error": {"error": {"text": "x"}}, "brief": {"request": "x"}}[task]
        p, rest = self._render(task, user_turn(task, probe))
        if p == prefix and ids:
            self.adapter.register_prefix(task, ids)
        else:
            self.notes.append(f"chat template of {self.model_id} rewrites earlier turns: no KV prefix reuse for {task}")

    # -- decision -----------------------------------------------------------------------------------------------------------

    def decide(self, task: str, payload: dict) -> dict:
        prefix, rest = self._render(task, user_turn(task, payload))
        ids = self._encode(prefix) + self._encode(rest)
        limit = self.adapter.cfg.max_seq_len - 220
        if len(ids) > limit:
            raise BackendError("bad_request", f"prompt is {len(ids)} tokens, over the {limit} this model can take with room for a reply")
        n = len(payload.get("candidates") or []) or 8
        text = self.decoder.decode(ids, task, n, 160)
        try:
            return json.loads(text)
        except ValueError:
            raise BackendError("invalid_reply", f"the model wrote text that is not JSON: {text[:120]!r}") from None
