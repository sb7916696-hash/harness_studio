"""
From what the model writes to the final decision.

For a route task the model writes `route_reply` (intent, level, optional unclear / named). `resolve` applies the deterministic policy
(scenario/oracle.py) to that and to the LIVE candidates and limits, giving the full route decision (decision, ranking, reason,
needs). The ranking therefore always consists of offered candidates with their own transports, by construction, and eligibility
rules (quota, rest, permissions) are applied by code, not predicted by the model.

For error and brief tasks the model's reply is already the final structure.
"""
from __future__ import annotations

from jsonschema import Draft202012Validator

from vci_brain.integration.schemas import SCHEMAS, validate_output
from vci_brain.scenario import oracle
from vci_brain.scenario.vocab import REFUSAL_INTENTS

_REPLY_VALIDATOR = Draft202012Validator(SCHEMAS["route_reply"])
_ERROR_REPLY_VALIDATOR = Draft202012Validator(SCHEMAS["error_reply"])


def model_reply(scn: dict) -> dict:
    """The reply the model is trained to write for a scenario (gold)."""
    if scn["task"] == "error":
        return {"kind": "error", "class": scn["output"]["class"]}
    if scn["task"] != "route":
        return scn["output"]
    facts, out = scn["meta"]["facts"], scn["output"]
    reply: dict = {"kind": "route", "intent": out["intent"], "level": out["level"], "time": out["time"]}
    if facts.get("unclear"):
        reply["unclear"] = facts["unclear"]
    named = facts.get("named_app")
    if named:
        apps = [c["app"] for c in scn["input"]["candidates"]]
        reply["named"] = apps.index(named) if named in apps else "absent"
    return reply


def validate_reply(task: str, reply: object, candidates: list[dict] | None = None) -> list[str]:
    """Problems with what the model wrote (empty: valid). For route: schema, and `named` must point at an offered candidate."""
    if task == "error":
        return [f"{'/'.join(map(str, e.absolute_path)) or 'reply'}: {e.message}" for e in _ERROR_REPLY_VALIDATOR.iter_errors(reply)]
    if task != "route":
        return validate_output(task, reply, candidates)
    problems = [f"{'/'.join(map(str, e.absolute_path)) or 'reply'}: {e.message}" for e in _REPLY_VALIDATOR.iter_errors(reply)]
    if not problems and isinstance(reply.get("named"), int) and candidates is not None and reply["named"] >= len(candidates):
        problems.append(f"named index {reply['named']} is outside the {len(candidates)} candidates")
    return problems


def resolve(task: str, reply: dict, inp: dict) -> dict:
    """The final decision for a (valid) model reply and the live input."""
    if task == "error":
        record = inp["error"]
        hinted = record.get("retry_after_s") is not None or record.get("reset_in_s") is not None
        return oracle.error_oracle(reply["class"], hinted)
    if task != "route":
        return reply
    candidates = inp["candidates"]
    named = reply.get("named")
    facts = {"intent": reply["intent"], "level": reply["level"], "duration": reply["time"], "unclear": reply.get("unclear"),
             "named_app": candidates[named]["app"] if isinstance(named, int) else ("<absent>" if named == "absent" else None)}
    state = inp["state"]
    return oracle.route_oracle(facts, candidates, state["limits"], state.get("previous"), bool(state.get("duplicate")))


def resolve_guarded(task: str, reply: dict, inp: dict, request: str | None) -> tuple[dict, dict | None]:
    """`resolve`, plus the refusal corroboration step (integration/corroboration.py) for a live request.

    A refusal intent written by the model that the request text does not back is treated as a mistake: the rules decide as for a request
    with no clear intent (the intent is replaced by `unclear` WITHOUT the unclear flag, so the candidates are ranked, never refused for
    this). Returns (decision, guard); `guard` is None unless the model was overruled. The reply itself is never changed, the training
    labels (oracle) never see this, and with request=None this is exactly `resolve`.
    """
    if task != "route" or request is None or reply.get("intent") not in REFUSAL_INTENTS:
        return resolve(task, reply, inp), None
    from vci_brain.integration.corroboration import corroborates

    ok, _cue = corroborates(reply["intent"], request)
    if ok:
        return resolve(task, reply, inp), None
    overruled = {**reply, "intent": "unclear", "level": "none", "time": "none"}
    decision = resolve(task, overruled, inp)
    return decision, {"overruled_intent": reply["intent"], "why": "no matching cue in the request text; the rule-based policy decided"}
