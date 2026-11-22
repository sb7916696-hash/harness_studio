"""
Formal JSON Schemas of the control format's outputs, and the validator the harness applies to every model reply.

The nine output types of the specification map onto three task replies (the nine are different readings of the same
decision, and one object per task keeps the sequence short):

  route  -> intent_result (intent, level, needs), route_decision (decision, reason), application_ranking (ranking),
            task_plan (decision "split"), refusal (decision "refuse"), clarification_request (decision "needs_information")
  error  -> error_classification (class), recovery_recommendation (action, wait)
  brief  -> task_prompt (template, files, constraints, verify): the fields of a versioned template, filled from the request

`validate_output` checks the schema AND the rules a schema cannot state: the model may rank only the candidates it was
given, each with that candidate's own connection method, and may not repeat one. The model cannot invent an application.
Deterministic code, not the model, decides what happens next (it never executes anything).
"""
from __future__ import annotations

import json
from pathlib import Path

from jsonschema import Draft202012Validator

from vci_brain.scenario.vocab import (
    BRIEF_CONSTRAINTS, BRIEF_TEMPLATES, BRIEF_VERIFY, DECISIONS, DURATIONS, ERROR_ACTIONS, ERROR_CLASSES, INTENTS, LEVELS, REASONS, REFUSAL_INTENTS,
    TRANSPORTS,
)

SCHEMA_DIR = Path(__file__).resolve().parent / "schemas"
ROUTE_INTENTS = [*INTENTS, *REFUSAL_INTENTS, "unclear"]
_VIA = sorted(TRANSPORTS.values())

SCHEMAS: dict[str, dict] = {
    "route": {
        "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "vci/route_decision/1", "type": "object", "additionalProperties": False,
        "required": ["kind", "intent", "level", "time", "needs", "decision", "ranking", "reason"],
        "properties": {
            "kind": {"const": "route"},
            "intent": {"enum": ROUTE_INTENTS},
            "level": {"enum": list(LEVELS)},
            "time": {"enum": list(DURATIONS)},
            "needs": {"type": "array", "uniqueItems": True, "items": {"enum": ["repo", "terminal", "tools"]}, "maxItems": 3},
            "decision": {"enum": list(DECISIONS)},
            "ranking": {"type": "array", "maxItems": 3, "items": {"type": "object", "additionalProperties": False, "required": ["app", "via"],
                                                                      "properties": {"app": {"type": "string", "minLength": 1, "maxLength": 40}, "via": {"enum": _VIA}}}},
            "reason": {"enum": list(REASONS)},
        },
    },
    # What the model itself writes for a route task: only what needs reading the request. The decision, ranking and reason are then
    # derived by the deterministic policy (integration/resolve.py) from this plus the live candidates and limits. "named" is the
    # INDEX of the candidate the user asked for (the model points, it does not copy a name), or "absent" if the user named an
    # application that is not among the candidates.
    "route_reply": {
        "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "vci/route_reply/1", "type": "object", "additionalProperties": False,
        "required": ["kind", "intent", "level", "time"],
        "properties": {
            "kind": {"const": "route"},
            "intent": {"enum": ROUTE_INTENTS},
            "level": {"enum": list(LEVELS)},
            "time": {"enum": list(DURATIONS)},
            "unclear": {"enum": ["ambiguous_request", "conflicting_instructions"]},
            "named": {"anyOf": [{"type": "integer", "minimum": 0, "maximum": 7}, {"const": "absent"}]},
        },
    },
    # The model writes only the class (it has to read the provider's text); the action follows from the class and the wait from
    # whether the provider gave a retry or reset time, both by code (integration/resolve.py).
    "error_reply": {
        "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "vci/error_reply/1", "type": "object", "additionalProperties": False,
        "required": ["kind", "class"], "properties": {"kind": {"const": "error"}, "class": {"enum": list(ERROR_CLASSES)}},
    },
    "error": {
        "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "vci/error_decision/1", "type": "object", "additionalProperties": False,
        "required": ["kind", "class", "action", "wait"],
        "properties": {"kind": {"const": "error"}, "class": {"enum": list(ERROR_CLASSES)}, "action": {"enum": list(ERROR_ACTIONS)}, "wait": {"enum": ["none", "known", "assumed"]}},
    },
    "brief": {
        "$schema": "https://json-schema.org/draft/2020-12/schema", "$id": "vci/brief_decision/1", "type": "object", "additionalProperties": False,
        "required": ["kind", "template", "files", "constraints", "verify"],
        "properties": {
            "kind": {"const": "brief"}, "template": {"enum": list(BRIEF_TEMPLATES)},
            "files": {"type": "array", "maxItems": 6, "items": {"type": "string", "minLength": 1, "maxLength": 120}},
            "constraints": {"type": "array", "uniqueItems": True, "items": {"enum": list(BRIEF_CONSTRAINTS)}},
            "verify": {"type": "array", "uniqueItems": True, "items": {"enum": list(BRIEF_VERIFY)}},
        },
    },
}
_VALIDATORS = {name: Draft202012Validator(schema) for name, schema in SCHEMAS.items()}
NO_RANKING = ("defer", "refuse", "needs_information")


def validate_output(task: str, reply: object, candidates: list[dict] | None = None) -> list[str]:
    """Returns the list of problems (empty: valid). `candidates` is the list the model was given (route task)."""
    if task not in _VALIDATORS:
        return [f"unknown task {task!r}"]
    problems = [f"{'/'.join(map(str, e.absolute_path)) or 'reply'}: {e.message}" for e in _VALIDATORS[task].iter_errors(reply)]
    if problems or task != "route":
        return problems
    assert isinstance(reply, dict)
    ranking = reply["ranking"]
    if reply["decision"] in NO_RANKING and ranking:
        problems.append(f"decision {reply['decision']} must not rank applications")
    if reply["decision"] in ("execute", "split", "reroute") and not ranking:
        problems.append(f"decision {reply['decision']} needs at least one ranked application")
    if candidates is not None:
        via = {c["app"]: c["via"] for c in candidates}
        seen: set[str] = set()
        for entry in ranking:
            if entry["app"] not in via:
                problems.append(f"ranked application {entry['app']!r} was not offered")
            elif entry["via"] != via[entry["app"]]:
                problems.append(f"{entry['app']!r} is reached via {via[entry['app']]}, not {entry['via']}")
            if entry["app"] in seen:
                problems.append(f"{entry['app']!r} is ranked twice")
            seen.add(entry["app"])
    return problems


def canonical(reply: dict) -> str:
    """The exact text form of a reply: compact separators, keys in schema order. This is what the model is trained to write."""
    return json.dumps(reply, separators=(",", ":"), ensure_ascii=False)


def export_schemas(directory: Path = SCHEMA_DIR) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for name, schema in SCHEMAS.items():
        (directory / f"{name}.schema.json").write_text(json.dumps(schema, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    export_schemas()
    print("wrote", ", ".join(f"{n}.schema.json" for n in SCHEMAS), "to", SCHEMA_DIR)
