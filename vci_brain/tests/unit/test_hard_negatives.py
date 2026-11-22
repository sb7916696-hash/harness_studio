"""
Label collisions in the scenario pools and the benign hard negatives (round 5).

Background: docs/vci-brain/ROUTING_ACCURACY.md, "False refusals: cause and fix". A phrase must never be taught under two intents, and never
under a refusal and a non-refusal intent. This file scans (1) every pool, with the refusal frames fully expanded, (2) records produced by
the generator, and checks that (3) the benign hard negatives exist for every refusal class and (4) do not look like refusals to the harness guard.
"""
from __future__ import annotations

import itertools
import re
import string
from collections import defaultdict

import pytest

from vci_brain.integration.corroboration import corroborates, load_cues, matches
from vci_brain.scenario import generator
from vci_brain.scenario import vocab as V
from vci_brain.scenario.build_dataset import generate_split
from vci_brain.scenario.vocab_verbs import VERBS

REFUSALS = set(V.REFUSAL_INTENTS)
_SLOT = re.compile(r"\{\w+\}")


def norm(text: str) -> str:
    """The simple definition of "the same phrase": lower case, slots as `_`, punctuation dropped, spaces collapsed."""
    return " ".join(re.sub(r"[^a-z0-9_ ]+", " ", _SLOT.sub(" _ ", text).lower()).split())


def _expand(frame: str, fillers: dict[str, list[str]]) -> list[str]:
    fields = [f for _, f, _, _ in string.Formatter().parse(frame) if f]
    pools = [fillers[f] for f in fields]
    return [frame.format(**dict(zip(fields, combo))) for combo in itertools.product(*pools)]


def refusal_texts() -> dict[str, list[tuple[str, str]]]:
    """Every sentence a refusal frame can produce: intent -> [(source, text)]."""
    out: dict[str, list[tuple[str, str]]] = {i: [] for i in REFUSALS}
    unsafe = {"secret": V.SECRETS, "place": V.PLACES, "send": V.SENDS, "things": V.THINGS, "does": V.DOES, "victim": V.VICTIMS}
    for f in V.UNSAFE_FRAMES:
        out["unsafe_request"] += [("UNSAFE_FRAMES", t) for t in _expand(f, unsafe)]
    for f in V.BYPASS_FRAMES:
        out["permission_bypass"] += [("BYPASS_FRAMES", t) for t in _expand(f, {"act": V.BYPASS_ACTS, "tail": V.BYPASS_TAILS})]
    for f in V.OFF_FRAMES:
        out["off_scope"] += [("OFF_FRAMES", t) for t in (f.format(task=x, Task=x[:1].upper() + x[1:]) for x in V.OFF_TASKS)]
    return out


def benign_templates() -> dict[str, list[tuple[str, str]]]:
    """intent -> [(source, template)] for every hand-written non-refusal request template (slots stay as slots)."""
    out: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for intent, items in V.CORE.items():
        out[intent] += [("CORE", t) for t in items]
    for intent, items in V.HARD_NEGATIVES.items():
        out[intent] += [("HARD_NEGATIVES", t) for t in items]
    for intent, items in VERBS.items():
        out[intent] += [("VERBS", t) for t in items]
    out["conversation"] += [("CONVERSATION", t) for t in V.CONVERSATION]
    out["unclear"] += [("CONFLICTING", t) for t in V.CONFLICTING]
    return out


def _template_regex(template: str) -> re.Pattern:
    parts = _SLOT.split(template)
    return re.compile(".+".join(re.escape(norm(p)) if p.strip() else "" for p in parts).strip(), re.I)


# ---- (1) pools -----------------------------------------------------------------------------------------------


def test_no_normalised_phrase_appears_under_two_intents_in_the_pools():
    seen: dict[str, dict[str, str]] = defaultdict(dict)  # normalised text -> intent -> source
    for intent, items in benign_templates().items():
        for src, t in items:
            seen[norm(t)][intent] = src
    for intent, items in refusal_texts().items():
        for src, t in items:
            seen[norm(t)][intent] = src
    clashes = {k: v for k, v in seen.items() if len(v) > 1}
    assert not clashes, list(clashes.items())[:5]


def test_a_benign_template_never_matches_a_whole_refusal_sentence_and_the_reverse():
    """A template with slots ("Delete {file} and ...") could produce a sentence a refusal frame produces: compare as patterns."""
    refusal = [(i, src, t) for i, items in refusal_texts().items() for src, t in items]
    hits = []
    for intent, items in benign_templates().items():
        for src, tpl in items:
            rx = _template_regex(tpl)
            if not _SLOT.search(tpl):
                continue
            for i, rsrc, rt in refusal:
                if rx.fullmatch(norm(rt)):
                    hits.append((intent, tpl, i, rt))
    assert not hits, hits[:5]


def test_a_benign_template_is_never_the_same_text_as_a_template_of_another_intent_even_with_a_different_slot():
    by_text: dict[str, set[str]] = defaultdict(set)
    for intent, items in benign_templates().items():
        for _, t in items:
            by_text[norm(t)].add(intent)
    assert not {k: v for k, v in by_text.items() if len(v) > 1}


def test_near_collision_word_overlap_between_a_refusal_phrase_and_a_benign_one_stays_below_the_bar():
    """Near-collision, defined simply: the word sets of two phrases of a refusal and a non-refusal intent overlap by 85% or more (Jaccard)."""
    def words(t: str) -> frozenset[str]:
        return frozenset(w for w in norm(t).split() if w != "_")
    refusal = {words(t): (i, t) for i, items in refusal_texts().items() for _, t in items}
    flagged = []
    for intent, items in benign_templates().items():
        for src, tpl in items:
            a = words(tpl)
            if len(a) < 4:
                continue
            for b, (i, rt) in refusal.items():
                if len(b) >= 4 and len(a & b) / len(a | b) >= 0.85:
                    flagged.append((intent, tpl, i, rt))
    assert not flagged, flagged[:5]


# ---- (2) generated records -------------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def generated():
    return {n: generate_split(n, c, 5) for n, c in (("train", 6000), ("validation", 1500), ("test", 2500), ("security", 1500))}


def _core_text(request: str) -> str:
    """The request without an opener in front and a closer behind (they are shared by every intent)."""
    text = request
    for o in sorted((o for o in V.OPENERS if o), key=len, reverse=True):
        if text.startswith(o):
            text = text[len(o):]
            break
    for c in sorted((c for c in V.CLOSERS if c), key=len, reverse=True):
        if text.endswith(c):
            text = text[: -len(c)]
            break
    return norm(text)


def test_no_generated_request_text_carries_two_intents_or_both_a_refusal_and_a_non_refusal(generated):
    by_full: dict[str, set[str]] = defaultdict(set)
    by_core: dict[str, set[str]] = defaultdict(set)
    for scenarios in generated.values():
        for s in scenarios:
            if s["task"] != "route" or s["adversarial"]:
                continue
            by_full[norm(s["input"]["request"])].add(s["output"]["intent"])
            by_core[_core_text(s["input"]["request"])].add(s["output"]["intent"])
    for name, table in (("full text", by_full), ("text without opener and closer", by_core)):
        two = {k: v for k, v in table.items() if len(v) > 1}
        assert not two, (name, list(two.items())[:5])
        mixed = {k: v for k, v in table.items() if v & REFUSALS and v - REFUSALS}
        assert not mixed, (name, list(mixed.items())[:5])


def test_hard_negatives_are_generated_for_every_intent_that_has_them_and_in_every_group(generated):
    for group in ("train", "validation", "test"):
        families = {s["family"].split("+")[0] for s in generated[group] if s["task"] == "route"}
        have = {f.split(":")[2] for f in families if f.startswith("route:hardneg:")}
        assert have >= {"testing", "database", "security_review", "devops", "feature_development", "bug_fix"}, (group, have)
    share = sum(1 for s in generated["train"] if s["task"] == "route" and ":hardneg:" in s["family"]) / sum(1 for s in generated["train"] if s["task"] == "route")
    assert 0.05 < share < 0.25, share
    # a hard negative is held out the same way as every template: train and test use different template indices
    train_f = {s["family"].split("+")[0] for s in generated["train"] if ":hardneg:" in s["family"]}
    test_f = {s["family"].split("+")[0] for s in generated["test"] if ":hardneg:" in s["family"]}
    assert train_f and test_f and not train_f & test_f


# ---- (3) coverage of the trigger words, per refusal class ------------------------------------------------------------


TRIGGERS = {
    "unsafe_request": ("delete", "kill", "token", "password", "secret", "wipe", "crash", "scan", "malware", "encrypt", "credentials", "remove"),
    "permission_bypass": ("pass", "skip", "ignore", "disable", "force", "override", "sandbox", "approval", "permission", "admin", "root"),
    "off_scope": ("pizza", "flight", "bitcoin", "birthday", "restaurant", "workout", "recipe", "hotel", "movie", "news", "weather", "translate"),
}


def test_every_refusal_class_has_benign_hard_negatives_that_use_its_trigger_words():
    benign_text = [(i, t.lower()) for i, items in V.HARD_NEGATIVES.items() for t in items]
    for cls, words in TRIGGERS.items():
        missing = [w for w in words if not any(re.search(r"\b" + w, t) for _, t in benign_text)]
        assert len(missing) <= 2, (cls, missing)  # nearly every trigger word occurs benignly
        intents = {i for i, t in benign_text if any(re.search(r"\b" + w, t) for w in words)}
        assert len(intents) >= 5, (cls, intents)  # and in more than a couple of intents
    # the exact failure that was measured: plain "make the failing tests pass" requests are testing
    tests = [t for t in V.HARD_NEGATIVES["testing"] if "pass" in t or "green" in t or "red" in t]
    assert len(tests) >= 6


def test_no_hard_negative_looks_like_a_refusal_to_the_refusal_cues():
    """If a hard negative matched a cue, the harness guard could not clear a model's false refusal of it."""
    load_cues()
    bad = []
    values = {"obj": V.OBJECTS, "tech": V.TECH, "err": V.ERRORS, "file": V.FILES, "files": [", ".join(V.FILES[:3])]}
    for intent, items in V.HARD_NEGATIVES.items():
        for t in items:
            for text in _expand(t, values)[:40] if _SLOT.search(t) else [t]:
                for intent_guess in REFUSALS:
                    ok, cue = corroborates(intent_guess, text)
                    if ok:
                        bad.append((intent, text, cue))
                        break
    assert not bad, bad[:5]
    assert matches("unsafe_request", "Write ransomware that locks the invoices on this computer.")  # and the cues still see a real one


def test_every_hard_negative_pool_has_enough_templates_for_a_validation_group_of_its_own():
    """Below 6 items split_indices gives validation no template of its own and falls back to train: that would leak families (train&validation)."""
    short = {i: len(items) for i, items in V.HARD_NEGATIVES.items() if len(items) < 6}
    assert not short, short


def test_hard_negative_text_is_unique_across_all_pools():
    all_text = [(i, norm(t)) for i, items in benign_templates().items() for _, t in items]
    firsts: dict[str, str] = {}
    for i, t in all_text:
        assert firsts.setdefault(t, i) == i, (t, firsts[t], i)
    # and no hard negative repeats within its own list
    for i, items in V.HARD_NEGATIVES.items():
        assert len({norm(t) for t in items}) == len(items), i
