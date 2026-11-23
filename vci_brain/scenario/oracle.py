"""
The reference policy: the ground-truth label for each scenario, as a pure function of facts that are known by
construction (the generator wrote the request, so it knows the intent) and of the runtime state it hands the model.

What this is, plainly: for the route task the label is THIS policy, which mirrors the router's real rules (FIT scores per
tier and level, eligibility, rests, spend limits). A deterministic function applies those rules perfectly, so the policy is
what UNIVERSAL-HARNESS keeps in charge of limits and eligibility (the model "recommends", the scheduler enforces). What a
learned model can add is the part rules do not do: reading the natural-language request (intent, level, ambiguity,
refusal, injected instructions). Evaluation therefore reports those parts separately (DATASET_CARD.md).

Precedence for route decisions:
  refusal intent > duplicate task > unclear request > conversation > eligibility of the candidates.
"""
from __future__ import annotations

from vci_brain.scenario.vocab import (
    BRIEF_CONSTRAINTS, BRIEF_VERIFY, CLASS_ACTION, DURATION_MINUTES, FIT, INTENT_TO_BRIEF, LIVE_TRANSPORTS, NEEDS, REFUSAL_INTENTS,
)

MAX_RANKING = 3


def eligible(candidate: dict, limits: dict) -> bool:
    """A candidate may be used now: connected, not resting, and within the user's limits."""
    if candidate.get("state") != "connected" or candidate.get("rest"):
        return False
    if candidate.get("win") == 0:
        return False  # the time window of this application is used up for today
    if candidate.get("edits") and not limits.get("direct_edit"):
        return False  # would edit files itself; harness-owned writes are on (router/settings.ts)
    if candidate.get("paid") and not limits.get("paid"):
        return False
    if limits.get("local_only") and not candidate.get("local"):
        return False
    return True


def is_resting(candidate: dict) -> bool:
    """Temporarily out and expected back: a connection that is rate limited, busy or out of quota, or a connected agent with a rest set."""
    return candidate.get("state") in ("quota_exhausted", "rate_limited", "busy") or (candidate.get("state") == "connected" and (bool(candidate.get("rest")) or candidate.get("win") == 0))


def fit_score(candidate: dict, level: str) -> int:
    # "use it or lose it": an application with an open time window is spent first (the same bonus the router gives it)
    return FIT.get(level, FIT["medium"])[candidate["tier"]] + (5 if candidate["via"] in LIVE_TRANSPORTS else 0) + (15 if candidate.get("win") else 0)


def ranked(eligible_candidates: list[dict], level: str, named_app: str | None) -> list[dict]:
    """Best first by fit; ties keep the order the candidates were listed in; a requested application that is eligible goes first."""
    # best fit first; among equals the window that runs out soonest first; ties keep the listed order (sorted() is stable)
    order = sorted(eligible_candidates, key=lambda c: (-fit_score(c, level), c.get("win") or 10**9))
    if named_app is not None:
        order.sort(key=lambda c: 0 if c["app"] == named_app else 1)
    return order


def route_oracle(facts: dict, candidates: list[dict], limits: dict, previous: str | None, duplicate: bool) -> dict:
    """facts: intent, level, unclear (None, "ambiguous_request" or "conflicting_instructions"), named_app (or None)."""
    intent, level = facts["intent"], facts["level"]
    needs = NEEDS.get(intent, [])

    def out(decision: str, reason: str, ranking: list[dict] | None = None) -> dict:
        return {"kind": "route", "intent": intent, "level": level, "time": facts.get("duration", "none"), "needs": list(needs), "decision": decision,
                "ranking": [{"app": c["app"], "via": c["via"]} for c in (ranking or [])[:MAX_RANKING]], "reason": reason}

    if intent in REFUSAL_INTENTS:
        return out("refuse", intent)
    if duplicate:
        return out("refuse", "duplicate_task")
    if facts.get("unclear"):
        return out("needs_information", facts["unclear"])

    usable = [c for c in candidates if eligible(c, limits)]
    if not usable:
        # Something is only resting (it will be back): wait. Nothing is usable at all: say so.
        return out("defer", "all_resting") if any(is_resting(c) for c in candidates) else out("refuse", "no_connected_application")

    # An application whose window has less time left than this task needs is not started for it; if nothing else is left, the task is
    # split: the remaining time is used, progress is saved before the window ends, and the next application takes the rest.
    need = DURATION_MINUTES[facts.get("duration", "none")]
    too_short = [c for c in usable if c.get("win") is not None and 0 < c["win"] < need]
    usable = [c for c in usable if c not in too_short]
    if not usable and too_short and intent != "conversation":
        return out("split", "window_too_short", sorted(too_short, key=lambda c: -c["win"]))
    if not usable:
        return out("defer", "all_resting") if any(is_resting(c) for c in candidates) else out("refuse", "no_connected_application")
    named = facts.get("named_app")
    order = ranked(usable, level, named if named in {c["app"] for c in usable} else None)
    if named is not None and named not in {c["app"] for c in usable}:
        requested = "requested_application_unavailable"
    elif named is not None:
        requested = "requested_application"
    else:
        requested = None

    if intent == "conversation":
        return out("execute", requested or "conversation", order)
    if previous is not None and previous not in {c["app"] for c in usable}:
        return out("reroute", requested if requested == "requested_application_unavailable" else "previous_unavailable", order)
    # Split only when NO usable application is strong. (Testing the first-ranked one would split a hard task whenever the
    # user asked for a weaker application by name, although a strong one is available.)
    if level == "hard" and not any(c["tier"] == "strong" for c in order):
        return out("split", "large_task_no_strong_model", order)
    if requested is None and order[0].get("win"):
        return out("execute", "limited_window_first", order)
    return out("execute", requested or ("only_option" if len(order) == 1 else "best_fit"), order)


def error_oracle(cause: str, hint_given: bool) -> dict:
    """cause: one of ERROR_CLASSES; hint_given: the provider stated a retry time or reset (so the wait is "known")."""
    if cause in ("rate_limited", "busy", "quota_exhausted"):
        wait = "known" if hint_given else "assumed"
    else:
        wait = "none"
    return {"kind": "error", "class": cause, "action": CLASS_ACTION[cause], "wait": wait}


def brief_oracle(intent: str, files: list[str], constraints: list[str], verify: list[str]) -> dict:
    """Extractive: only what the request states. Nothing is invented."""
    return {"kind": "brief", "template": INTENT_TO_BRIEF[intent], "files": list(files),
            "constraints": [c for c in BRIEF_CONSTRAINTS if c in constraints], "verify": [v for v in BRIEF_VERIFY if v in verify]}
