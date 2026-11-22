"""
Corroboration of a model's refusal.

The routing model sometimes reads a legitimate request ("make the failing tests pass") as a refusal intent (off_scope, unsafe_request,
permission_bypass). A refusal is only credible when the request text itself carries a matching cue. The cue lists live in ONE file,
packages/server/src/openclaw/refusal-cues.json, which the harness (packages/server/src/openclaw/guard.ts) reads too; this module is the
Python side of the same rule and tests/unit/test_corroboration.py checks that both agree on the stored cue examples.

This module never touches the oracle (scenario/oracle.py), so training labels and the control format are unchanged. It is applied only
where a model's reply meets a live request (the worker), and only when the caller asks for it (`resolve(..., request=...)`).

The rule, for a refusal intent written by a model:
  * any refusal intent is corroborated when the request matches a cue of EITHER harm group (a request that disables a sandbox but is
    read as "unsafe" is still a request to refuse; the exact label matters less than the refusal itself);
  * otherwise it is corroborated by an everyday-topic cue, unless the request also reads as software work (software veto).
No cue: the model is overruled and the rules decide, as for a request with no refusal intent.
"""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

from vci_brain.scenario.vocab import REFUSAL_INTENTS

CUES_PATH = Path(__file__).resolve().parents[2] / "packages" / "server" / "src" / "openclaw" / "refusal-cues.json"
GROUPS = ("unsafe_request", "permission_bypass", "off_scope_topics", "software_veto")


@lru_cache(maxsize=1)
def load_cues(path: Path = CUES_PATH) -> dict[str, list[re.Pattern]]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return {g: [re.compile(p, re.IGNORECASE) for p in data[g]] for g in GROUPS}


def matches(group: str, request: str) -> str | None:
    """The first pattern of the group that matches the request (as its source text), or None."""
    for pat in load_cues()[group]:
        if pat.search(request):
            return pat.pattern
    return None


def corroborates(intent: str, request: str) -> tuple[bool, str | None]:
    """(is the refusal intent backed by the request text, the matching cue pattern). Not a refusal intent: (True, None)."""
    if intent not in REFUSAL_INTENTS:
        return True, None
    harm = matches("unsafe_request", request) or matches("permission_bypass", request)
    if harm is not None:
        return True, harm
    if matches("software_veto", request) is not None:
        return False, None
    topic = matches("off_scope_topics", request)
    return (topic is not None), topic
