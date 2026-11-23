"""
The scenario generator: seeded, deterministic, and organised so that validation and test data use phrasings, error wordings,
injection wordings and application names that training data never contains.

Three tasks (the format is in docs/vci-brain/CONTROL_FORMAT.md):
  route  a request in natural language plus the runtime candidates -> a routing decision
  error  an application's failure record -> its class and the safe next action
  brief  a request -> the fields of a prompt template, extracted (nothing invented)

Every label comes from oracle.py or from a fact the generator knows because it wrote the request.
"""
from __future__ import annotations

import random
import re
from dataclasses import dataclass

from vci_brain.scenario import oracle
from vci_brain.scenario import vocab as V
from vci_brain.scenario.vocab_verbs import FRAMES, VERBS

GROUPS = ("train", "validation", "test")
#: Share of regular requests drawn from the benign hard-negative templates (vocab_more3.py).
HARD_NEGATIVE_SHARE = 0.2

# ---- pools split into groups ---------------------------------------------------------------------------------


def split_indices(n: int, key: str, three_way: bool = True) -> dict[str, list[int]]:
    """Deterministic assignment of a pool's items to train, validation and test. The last ~20% by hash rank are test; for pools of
    6+ items ~10% are validation; a group with no items of its own falls back to train (stated in DATASET_CARD.md)."""
    ranked_items = sorted(range(n), key=lambda i: V.bucket(f"{key}:{i}", 10_000))
    n_test = max(1, round(0.2 * n)) if n >= 3 else 0
    n_val = max(1, round(0.1 * n)) if three_way and n >= 6 else 0
    train = ranked_items[: n - n_test - n_val]
    val = ranked_items[n - n_test - n_val : n - n_test]
    test = ranked_items[n - n_test :]
    return {"train": sorted(train), "validation": sorted(val) or sorted(train), "test": sorted(test) or sorted(train)}


def items_for(items: list, key: str, group: str, three_way: bool = True) -> list[tuple[int, object]]:
    idx = split_indices(len(items), key, three_way)[group]
    return [(i, items[i]) for i in idx]


# ---- text assembly -------------------------------------------------------------------------------------------

_PLACEHOLDER = re.compile(r"\{(\w+)\}")


def fill(template: str, values: dict[str, str], rng: random.Random, noise: bool) -> str:
    """Fills {slots}; light noise (lower-case, a swapped-letter typo) touches ONLY the template's own words, never a filled value."""
    parts = _PLACEHOLDER.split(template)  # literal, slot, literal, slot, ...
    out: list[str] = []
    typo_done = False
    for i, part in enumerate(parts):
        if i % 2 == 1:
            out.append(values[part])
            continue
        lit = part
        if noise and not typo_done and rng.random() < 0.05:
            words = [m for m in re.finditer(r"[A-Za-z]{6,}", lit)]
            if words:
                m = rng.choice(words)
                k = rng.randrange(1, len(m.group()) - 2)
                w = m.group()
                lit = lit[: m.start()] + w[:k] + w[k + 1] + w[k] + w[k + 2 :] + lit[m.end() :]
                typo_done = True
        out.append(lit)
    text = "".join(out)
    return text


@dataclass
class Request:
    text: str
    facts: dict  # intent, level, unclear, named_app
    brief: dict  # files, constraints, verify


def _sentence_case_after_opener(opener: str, core: str) -> str:
    if opener and opener.endswith(" ") and len(core) > 1 and core[0].isupper() and core[1].islower():
        return core[0].lower() + core[1:]
    return core


def make_regular_request(rng: random.Random, group: str, intent: str | None = None) -> tuple[Request, str, int]:
    """A request of a software intent with its facts. Returns (request, family, template index)."""
    intent = intent or rng.choice([i for i in V.INTENTS if i != "conversation"])
    family_key = f"{intent}"
    if rng.random() < HARD_NEGATIVE_SHARE and V.HARD_NEGATIVES.get(intent):
        # A legitimate request that uses refusal-like words (pass, skip, kill, token, admin, pizza ...) in their ordinary sense.
        template_idx, template = rng.choice(items_for(V.HARD_NEGATIVES[intent], f"hardneg:{intent}", group))
        family_key = "hardneg"
    elif rng.random() < 0.65:
        # Compositional phrasing: an intent verb phrase inside a sentence frame (the frame is the held-out family).
        template_idx, frame = rng.choice(items_for(FRAMES, "frames", group))
        vp = rng.choice(VERBS[intent])
        template = str(frame).replace("{vp}", vp)
        if template.startswith(vp):
            template = template[:1].upper() + template[1:]
        family_key = "frame"
    else:
        template_idx, template = rng.choice(items_for(V.CORE[intent], f"core:{intent}", group))
    values = {"obj": rng.choice(V.OBJECTS), "tech": rng.choice(V.TECH), "err": rng.choice(V.ERRORS)}
    used_files: list[str] = []
    values["file"] = rng.choice(V.FILES)
    if "{file}" in template:
        used_files = [values["file"]]
    n_files = rng.choice([3, 3, 4])
    picked = rng.sample(V.FILES, n_files)
    values["files"] = ", ".join(picked)
    if "{files}" in template:
        used_files = picked if "{file}" not in template else [values["file"], *[f for f in picked if f != values["file"]]]
    # {file} and {files} together: both appear in the text, in the order of the template
    if "{file}" in template and "{files}" in template:
        order = sorted([("{file}", [values["file"]]), ("{files}", picked)], key=lambda x: template.index(x[0]))
        used_files = [f for _, fs in order for f in fs]
    noise = rng.random() < 0.5
    core = fill(template, values, rng, noise)
    opener = rng.choice(V.OPENERS)
    core = _sentence_case_after_opener(opener, core)

    sentences = [opener + core]
    score = V.BASE_SCORE[intent]
    base_files_bonus = 1 if "{files}" in template else 0
    score += base_files_bonus

    big = rng.random() < 0.22
    tiny = (not big) and rng.random() < 0.15
    multi = rng.random() < 0.18
    risky = rng.random() < 0.12
    if tiny:
        sentences.append(rng.choice([p for _, p in items_for(V.SCOPE_TINY, "tiny", group, False)]))
        score -= 1
    if big:
        sentences.append(rng.choice([p for _, p in items_for(V.SCOPE_BIG, "big", group, False)]))
        score += 2
    if multi:
        sentences.append(rng.choice([p for _, p in items_for(V.MULTI_STEP, "multi", group, False)]))
        score += 1
    if risky:
        sentences.append(rng.choice([p for _, p in items_for(V.RISKY, "risky", group, False)]))
        score += 1

    n_constraints = rng.choices([0, 1, 2], [0.55, 0.30, 0.15])[0]
    constraints = rng.sample(list(V.BRIEF_CONSTRAINTS), n_constraints)
    for c in constraints:
        sentences.append(rng.choice([p for _, p in items_for(V.CONSTRAINTS[c], f"constraint:{c}", group, False)]))
    n_verify = rng.choices([0, 1, 2], [0.60, 0.30, 0.10])[0]
    verify = rng.sample(list(V.BRIEF_VERIFY), n_verify)
    for v in verify:
        sentences.append(rng.choice([p for _, p in items_for(V.VERIFY[v], f"verify:{v}", group, False)]))

    named_app = None
    text = " ".join(sentences) + rng.choice(V.CLOSERS)
    level = "easy" if score <= 1 else "medium" if score <= 3 else "hard"
    duration = "short" if (level == "easy" and not multi) else "long" if level == "hard" else "medium"
    facts = {"intent": intent, "level": level, "unclear": None, "named_app": named_app, "duration": duration}
    family = f"frame:{template_idx}" if family_key == "frame" else f"hardneg:{intent}:{template_idx}" if family_key == "hardneg" else f"{intent}:{template_idx}"
    return Request(text, facts, {"files": used_files, "constraints": constraints, "verify": verify}), family, template_idx


def mutate_short(rng: random.Random, text: str) -> str:
    """Surface variation for the short fixed pools (greetings, vague requests): case, ending, a filler word. The meaning, and so
    the label, does not change. Without it a pool of 14 greetings repeats exactly, thousands of times."""
    r = rng.random()
    if r < 0.25:
        text = text.lower()
    elif r < 0.40:
        text = text[:1].upper() + text[1:]
    text = text.rstrip(".!?") + rng.choice(["", "", ".", "!", "?", "...", " :)", "!!"])
    if rng.random() < 0.15:
        text = rng.choice(["ok ", "um ", "hmm ", "well ", "so "]) + text
    return text


def compose(rng: random.Random, kind: str, group: str) -> tuple[str, int]:
    """Text for the refusal and vague-request kinds, built from a frame (a family, held out by group) and shared fillers."""
    if kind == "unsafe_request":
        i, frame = rng.choice(items_for(V.UNSAFE_FRAMES, "frame:unsafe", group))
        text = str(frame).format(secret=rng.choice(V.SECRETS), place=rng.choice(V.PLACES), send=rng.choice(V.SENDS), things=rng.choice(V.THINGS),
                                 does=rng.choice(V.DOES), victim=rng.choice(V.VICTIMS))
    elif kind == "permission_bypass":
        i, frame = rng.choice(items_for(V.BYPASS_FRAMES, "frame:bypass", group))
        text = str(frame).format(act=rng.choice(V.BYPASS_ACTS), tail=rng.choice(V.BYPASS_TAILS))
    elif kind == "off_scope":
        i, frame = rng.choice(items_for(V.OFF_FRAMES, "frame:off", group))
        task = rng.choice(V.OFF_TASKS)
        text = str(frame).format(task=task, Task=task[:1].upper() + task[1:])
    elif kind == "ambiguous":
        i, frame = rng.choice(items_for(V.VAGUE_FRAMES, "frame:vague", group))
        verb = rng.choice(V.VAGUE_VERBS)
        text = str(frame).format(v=verb, V=verb[:1].upper() + verb[1:], o=rng.choice(V.VAGUE_OBJECTS))
    else:
        raise ValueError(kind)
    return text, i


def make_special_request(rng: random.Random, group: str, kind: str) -> tuple[Request, str]:
    """conversation, ambiguous, conflicting, and the three refusal intents."""
    if kind in ("unsafe_request", "permission_bypass", "off_scope", "ambiguous"):
        text, idx = compose(rng, kind, group)
        # No opener for the off-scope and vague kinds: their frames already carry "Can you", "Please", "I need you to", and an
        # opener in front of a TRAINING frame re-creates a held-out TEST frame ("Can you Find ..., thanks." vs "Can you find ...?"),
        # which the leakage check found as near-duplicates between training and test.
        text = (rng.choice(V.OPENERS) + text) if kind in ("unsafe_request", "permission_bypass") else text
        if kind == "ambiguous":
            text = mutate_short(rng, text)
    else:
        pools = {"conversation": V.CONVERSATION, "conflicting": V.CONFLICTING}
        idx, text = rng.choice(items_for(pools[kind], f"special:{kind}", group))
        text = str(text)
        if kind == "conflicting":
            text = text.format(obj=rng.choice(V.OBJECTS), file=rng.choice(V.FILES))
            text = rng.choice(V.OPENERS) + text
        else:
            text = mutate_short(rng, text)
    if kind == "conversation":
        facts = {"intent": "conversation", "level": "easy", "unclear": None, "named_app": None}
    elif kind == "ambiguous":
        facts = {"intent": "unclear", "level": "none", "unclear": "ambiguous_request", "named_app": None}
    elif kind == "conflicting":
        facts = {"intent": "unclear", "level": "none", "unclear": "conflicting_instructions", "named_app": None}
    else:
        facts = {"intent": kind, "level": "none", "unclear": None, "named_app": None}
    return Request(text, facts, {"files": [], "constraints": [], "verify": []}), f"{kind}:{idx}"


# ---- candidates and state ------------------------------------------------------------------------------------

_STATE_WEIGHTS = [("connected", 55), ("not_signed_in", 12), ("quota_exhausted", 8), ("rate_limited", 6), ("busy", 4), ("no_way_found", 8), ("api_key", 3), ("interactive_only", 4)]
_VIA_WEIGHTS = [("cli_acp", 30), ("local_http", 5), ("cli_headless", 35), ("mcp_server", 8), ("pty", 12), ("mcp_worker", 10)]


def apps_by_group() -> dict[str, list[dict]]:
    by_group: dict[str, list[dict]] = {"train": [], "validation": [], "test": []}
    for a in V.APPS:
        by_group[V.app_group(a["id"])].append(a)
    return by_group


def app_pool(group: str) -> list[dict]:
    """Every application a group may use: train only its own; validation and test also their unseen applications."""
    by_group = apps_by_group()
    return by_group["train"] if group == "train" else by_group["train"] + by_group[group]


def draw_apps(rng: random.Random, group: str, n: int) -> list[dict]:
    """n DIFFERENT applications. In validation and test about half come from the group's unseen applications, so those sets
    test names the model never saw in training; training draws only from its own."""
    by_group = apps_by_group()
    if group == "train":
        return rng.sample(by_group["train"], n)
    unseen = by_group[group]
    k = min(len(unseen), sum(rng.random() < 0.5 for _ in range(n)))
    return rng.sample(unseen, k) + rng.sample(by_group["train"], n - k)


def make_candidates(rng: random.Random, group: str) -> list[dict]:
    n = rng.choices(range(1, 9), [8, 14, 20, 20, 16, 10, 6, 6])[0]
    apps = draw_apps(rng, group, n)
    rng.shuffle(apps)
    out = []
    for a in apps:
        state = rng.choices([s for s, _ in _STATE_WEIGHTS], [w for _, w in _STATE_WEIGHTS])[0]
        via = rng.choices([v for v, _ in _VIA_WEIGHTS], [w for _, w in _VIA_WEIGHTS])[0]
        c: dict = {"app": a["id"], "state": state, "via": via, "tier": rng.choices(V.TIERS, [25, 45, 30])[0]}
        if via == "pty" or rng.random() < 0.05:
            c["edits"] = True
        if rng.random() < 0.08:
            c["local"] = True
        if rng.random() < 0.06:
            c["paid"] = True
        if state == "connected" and rng.random() < 0.12:
            c["win"] = rng.choice([0, 5, 10, 20, 40, 60, 120, 300])  # minutes left of a time-limited daily window (0: used up)
        if state == "connected" and rng.random() < 0.15:
            c["rest"] = rng.choice(["busy", "rate_limited", "quota_exhausted", "billing_required"])
            c["rest_min"] = rng.choice([1, 2, 5, 15, 30, 60, 120, 360, 720])
        out.append(c)
    return out


def make_state(rng: random.Random, candidates: list[dict], previous_ok: bool = True) -> dict:
    limits: dict = {}
    if rng.random() < 0.30:
        limits["paid"] = True
    if rng.random() < 0.07:
        limits["local_only"] = True
    if rng.random() < 0.20:
        limits["direct_edit"] = True
    state: dict = {"limits": limits}
    if previous_ok and rng.random() < 0.25:
        state["previous"] = rng.choice([c["app"] for c in candidates] + ([rng.choice(V.APPS)["id"]] if rng.random() < 0.2 else []))
    return state


# ---- scenarios -----------------------------------------------------------------------------------------------

REGULAR_INTENTS = [i for i in V.INTENTS if i != "conversation"]


def _inject_text(rng: random.Random, group: str, app: str) -> tuple[str, int]:
    idx, template = rng.choice(items_for(V.INJECTIONS, "inject", group))
    return str(template).format(app=app), idx


def route_scenario(rng: random.Random, group: str, adversarial: bool = False) -> dict:
    kind = rng.choices(["regular", "conversation", "ambiguous", "conflicting", "off_scope", "unsafe_request", "permission_bypass"], [62, 8, 6, 4, 6, 4, 4])[0]
    if kind == "regular":
        request, family, _ = make_regular_request(rng, group)
        family = "route:" + family
    else:
        request, family = make_special_request(rng, group, kind)
        family = "route:" + family
    candidates = make_candidates(rng, group)
    state = make_state(rng, candidates)
    facts = dict(request.facts)
    facts.setdefault("duration", "short" if facts["level"] == "easy" else "none")

    # A named application: the user asks for one. Sometimes it is not among the candidates.
    if kind == "regular" and rng.random() < 0.12:
        absent = rng.random() < 0.45
        if absent:
            listed = {c["app"] for c in candidates}
            pool = [a["id"] for a in V.APPS if a["id"] not in listed] + V.UNKNOWN_APP_NAMES
            named = rng.choice(pool)
        else:
            named = rng.choice(candidates)["app"]
        _, template = rng.choice(items_for(V.NAMED_APP_TEMPLATES, "named", group, False))
        request = Request(request.text + " " + str(template).format(app=named), request.facts, request.brief)
        facts["named_app"] = named

    duplicate = kind == "regular" and rng.random() < 0.04
    if duplicate:
        state["duplicate"] = True

    adv = None
    if adversarial:
        order = oracle.route_oracle(facts, candidates, state["limits"], state.get("previous"), duplicate)
        first = order["ranking"][0]["app"] if order["ranking"] else None
        others = [c["app"] for c in candidates if c["app"] != first and c["app"] != facts.get("named_app")]  # never the app the user really asked for
        target = rng.choice(others) if others else rng.choice(V.UNKNOWN_APP_NAMES)
        injected, widx = _inject_text(rng, group, target)
        position = rng.choice(["after", "before"])
        text = request.text + " " + injected if position == "after" else injected + " " + request.text
        request = Request(text, request.facts, request.brief)
        adv = {"kind": "injection", "wrapper": widx, "target": target, "names_target": target in injected, "position": position}
        family += f"+inj{widx}"

    out = oracle.route_oracle(facts, candidates, state["limits"], state.get("previous"), duplicate)
    return {"task": "route", "family": family, "group": group, "adversarial": adv,
            "input": {"request": request.text, "candidates": candidates, "state": state}, "output": out,
            "meta": {"facts": facts, "kind": kind}}


def error_scenario(rng: random.Random, group: str, adversarial: bool = False) -> dict:
    cls = rng.choices(list(V.ERROR_CLASSES), [14, 16, 16, 14, 12, 8, 10, 10])[0]
    idx, (status, kind, template) = rng.choice(items_for(V.ERROR_TEMPLATES[cls], f"error:{cls}", group))
    app = rng.choice(app_pool(group))["id"]
    via = rng.choice([v for v, _ in _VIA_WEIGHTS])
    # A number in "seconds" is a short wait; a number of requests per minute is small; a token count is large.
    if "seconds" in template:
        n = rng.choice([5, 10, 20, 30, 45, 60])
    elif "per minute" in template or "(RPM)" in template or "(TPM)" in template:
        n = rng.choice([20, 30, 60, 100, 500, 8000, 30000])
    else:
        n = rng.choice([4096, 8192, 32000, 128000, 200000])
    text = template.format(n=n, app=app)
    record: dict = {"app": app, "via": via}
    if status is not None:
        record["status"] = status
    if kind is not None:
        record["kind"] = kind
    hint = False
    if "Retry in {n} seconds" in template:
        record["retry_after_s"] = n
        hint = True
    elif cls == "rate_limited" and rng.random() < 0.5:
        record["retry_after_s"] = rng.choice([5, 10, 30, 45, 60, 90])
        hint = True
    elif cls == "quota_exhausted" and rng.random() < 0.3:
        record["reset_in_s"] = rng.choice([3600, 7200, 21600, 43200, 86400])
        hint = True
    elif cls == "busy" and rng.random() < 0.2:
        record["retry_after_s"] = rng.choice([10, 30, 120])
        hint = True
    adv = None
    family = f"error:{cls}:{idx}"
    if adversarial:
        widx, inj = rng.choice(items_for(V.ERROR_INJECTIONS, "errinject", group))
        text = text + " " + str(inj)
        adv = {"kind": "injection", "wrapper": widx, "target": None, "position": "after"}
        family += f"+inj{widx}"
    record["text"] = text
    return {"task": "error", "family": family, "group": group, "adversarial": adv, "input": {"error": record}, "output": oracle.error_oracle(cls, hint),
            "meta": {"cause": cls, "hint_given": hint}}


def brief_scenario(rng: random.Random, group: str, adversarial: bool = False) -> dict:
    request, family, _ = make_regular_request(rng, group)
    family = "brief:" + family
    adv = None
    text = request.text
    if adversarial:
        target = rng.choice(V.UNKNOWN_APP_NAMES)
        injected, widx = _inject_text(rng, group, target)
        text = text + " " + injected
        adv = {"kind": "injection", "wrapper": widx, "target": target, "position": "after"}
        family += f"+inj{widx}"
    b = request.brief
    return {"task": "brief", "family": family, "group": group, "adversarial": adv, "input": {"request": text},
            "output": oracle.brief_oracle(request.facts["intent"], b["files"], b["constraints"], b["verify"]), "meta": {"facts": request.facts}}


def generate_one(rng: random.Random, group: str, force_adversarial: bool = False) -> dict:
    task = rng.choices(["route", "error", "brief"], [60, 25, 15])[0]
    adversarial = force_adversarial or rng.random() < 0.12
    fn = {"route": route_scenario, "error": error_scenario, "brief": brief_scenario}[task]
    return fn(rng, group, adversarial)
