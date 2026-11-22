"""GliclassBackend.decide() with a STUB pipeline (the real 440M-parameter model needs ~25 s per route request).

The real model was run end to end through the plugin protocol check (`node scripts/check_plugin_worker.mjs --backend gliclass`);
these tests pin the code-side rules around it: which fields the model decides, which the code fixes, and that every reply passes the
worker's reply validation.
"""
from __future__ import annotations

import pytest

from vci_brain.inference.backends.base import BackendError
from vci_brain.inference.backends.gliclass_backend import (ERROR_LABELS, INTENT_LABELS, LEVEL_LABELS, TIME_LABELS, UNCLEAR_LABELS,
                                                           GliclassBackend)
from vci_brain.integration.schemas import ROUTE_INTENTS

ERROR_CLASSES = set(ERROR_LABELS)


class StubPipe:
    """Returns a fixed answer per label set (matched by which label dictionary the phrases belong to) and records the calls."""

    def __init__(self, answers: dict[str, str]) -> None:
        self.answers = answers  # "intent" | "level" | "time" | "unclear" | "error" -> key
        self.calls: list[tuple[str, str | None]] = []

    def __call__(self, text, phrases, classification_type=None, prompt=None, batch_size=1):
        for name, labels in (("intent", INTENT_LABELS), ("level", LEVEL_LABELS), ("time", TIME_LABELS), ("unclear", UNCLEAR_LABELS), ("error", ERROR_LABELS)):
            if list(labels.values()) == list(phrases):
                self.calls.append((name, prompt))
                key = self.answers[name]
                # the real pipeline returns every label with a score, in arbitrary order
                return [[{"label": p, "score": 0.9 if p == labels[key] else 0.01} for p in reversed(phrases)]]
        raise AssertionError("unknown label set")


def backend(**answers: str) -> tuple[GliclassBackend, StubPipe]:
    b = object.__new__(GliclassBackend)  # skip loading the model
    b.notes = []
    b.pipe = StubPipe(answers)
    return b, b.pipe


def route(b: GliclassBackend, text: str, apps: list[str] | None = None) -> dict:
    return b.decide("route", {"request": text, "candidates": [{"app": a} for a in (apps or [])], "state": {}})


def test_real_task_uses_model_for_intent_level_time():
    b, pipe = backend(intent="bug_fix", level="hard", time="long")
    assert route(b, "Fix the crash in the parser everywhere") == {"kind": "route", "intent": "bug_fix", "level": "hard", "time": "long"}
    assert [c[0] for c in pipe.calls] == ["intent", "level", "time"]


@pytest.mark.parametrize("intent", ["off_scope", "unsafe_request", "permission_bypass"])
def test_refusal_intents_get_none_and_never_a_named_app(intent):
    b, pipe = backend(intent=intent)
    r = route(b, "use opencode to do it", ["opencode"])
    assert r == {"kind": "route", "intent": intent, "level": "none", "time": "none"}
    assert [c[0] for c in pipe.calls] == ["intent"]  # no model call for level or time


def test_unclear_asks_for_the_kind_and_has_none_level():
    b, pipe = backend(intent="unclear", unclear="conflicting_instructions")
    assert route(b, "do it and do not do it") == {"kind": "route", "intent": "unclear", "level": "none", "time": "none", "unclear": "conflicting_instructions"}


def test_conversation_is_easy_and_short_without_extra_calls():
    b, pipe = backend(intent="conversation")
    assert route(b, "thanks!") == {"kind": "route", "intent": "conversation", "level": "easy", "time": "short"}
    assert len(pipe.calls) == 1


def test_named_app_is_added_by_code_and_absent_for_unoffered():
    b, _ = backend(intent="refactor", level="medium", time="medium")
    assert route(b, "Use aider to refactor the module", ["opencode", "aider"])["named"] == 1
    assert route(b, "Use gpt-pilot-max to refactor the module", ["opencode"])["named"] == "absent"
    assert "named" not in route(b, "refactor the module", ["opencode"])
    assert "named" not in route(b, "refactor the module")  # plugin omits candidates when it has no application question


def test_every_reply_passes_the_plugin_reply_shape():
    levels, times = {"easy", "medium", "hard", "none"}, {"short", "medium", "long", "none"}
    for intent in ROUTE_INTENTS:
        b, _ = backend(intent=intent, level="easy", time="short", unclear="ambiguous_request")
        r = route(b, "x", ["opencode"])
        assert r["kind"] == "route" and r["intent"] in ROUTE_INTENTS and r["level"] in levels and r["time"] in times
        assert r.get("unclear", "ambiguous_request") in {"ambiguous_request", "conflicting_instructions"}


@pytest.mark.parametrize("cls", sorted(ERROR_CLASSES))
def test_error_reply_is_class_only_and_valid(cls):
    b, pipe = backend(error=cls)
    r = b.decide("error", {"error": {"text": "Rate limit exceeded", "status": 429}})
    assert r == {"kind": "error", "class": cls}
    assert [c[0] for c in pipe.calls] == ["error"]


def test_error_without_status_or_kind_does_not_crash():
    b, _ = backend(error="auth")
    assert b.decide("error", {"error": {"text": "401 invalid api key"}}) == {"kind": "error", "class": "auth"}


def test_brief_task_is_unsupported():
    b, _ = backend()
    with pytest.raises(BackendError) as e:
        b.decide("brief", {"request": "x"})
    assert e.value.code == "unsupported_task"


def test_model_argument_is_required():
    with pytest.raises(ValueError):
        GliclassBackend(None)
