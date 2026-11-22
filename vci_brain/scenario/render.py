"""
Turns a scenario into the text sequence the model reads and writes, and into token ids with a loss mask.

    <bos> <|system|> vci1 route <|request|> {request} <|candidates|> {candidates json} <|state|> {state json}
          <|decision|> {reply json} <|end|> <eos>

    <bos> <|system|> vci1 error <|state|> {error record json} <|decision|> {reply json} <|end|> <eos>
    <bos> <|system|> vci1 brief <|request|> {request} <|decision|> {reply json} <|end|> <eos>

Compact JSON (no spaces), lowercase snake_case labels. The six protocol markers are token ids put in by this module; EVERY
other piece of text goes through `encode_untrusted`, so a request, an error message or an application name containing
"<|decision|>" cannot forge a marker. Booleans that are false and fields that are absent are omitted from the input
(a missing `edits`, `local` or `paid` means false), which the deterministic code that builds the input does the same way.

The loss is taken only on what follows `<|decision|>`: the reply, `<|end|>` and `<eos>`.
"""
from __future__ import annotations

import json

from vci_brain.integration.resolve import model_reply
from vci_brain.integration.schemas import canonical

FORMAT_VERSION = "vci2"
IGNORE = -100


def compact(obj: object) -> str:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def indexed(candidates: list[dict]) -> list[dict]:
    """Candidates as the model sees them: each carries its position, so a named application can be pointed at by index."""
    return [{"i": i, **c} for i, c in enumerate(candidates)]


def segments(scn: dict) -> tuple[list[tuple[str, str]], str]:
    """(input segments, reply text). A segment is ("marker", name) or ("text", untrusted text) or ("trusted", text)."""
    task, inp = scn["task"], scn["input"]
    segs: list[tuple[str, str]] = [("marker", "<|system|>"), ("trusted", f"{FORMAT_VERSION} {task}")]
    if task == "route":
        segs += [("marker", "<|request|>"), ("text", inp["request"]), ("marker", "<|candidates|>"), ("text", compact(indexed(inp["candidates"]))),
                 ("marker", "<|state|>"), ("text", compact(inp["state"]))]
    elif task == "error":
        segs += [("marker", "<|state|>"), ("text", compact(inp["error"]))]
    elif task == "brief":
        segs += [("marker", "<|request|>"), ("text", inp["request"])]
    else:
        raise ValueError(f"unknown task {task!r}")
    segs.append(("marker", "<|decision|>"))
    return segs, canonical(model_reply(scn))


def to_ids(tok, scn: dict, with_reply: bool = True) -> tuple[list[int], list[int]]:
    """(input_ids, labels). With with_reply=False only the prompt up to <|decision|> is returned (for inference)."""
    segs, reply = segments(scn)
    ids: list[int] = [tok.bos_id]
    for kind, value in segs:
        if kind == "marker":
            ids.append(tok.ids[value])
        elif kind == "trusted":
            ids += tok.encode(value)
        else:
            ids += tok.encode_untrusted(value)
    labels = [IGNORE] * len(ids)
    if with_reply:
        tail = tok.encode_untrusted(reply) + [tok.ids["<|end|>"], tok.eos_id]
        ids += tail
        labels += tail
    return ids, labels


def render_text(scn: dict) -> str:
    """The sequence as readable text, for documentation and debugging."""
    segs, reply = segments(scn)
    return "".join(v if k != "marker" else v for k, v in segs) + reply + "<|end|>"
