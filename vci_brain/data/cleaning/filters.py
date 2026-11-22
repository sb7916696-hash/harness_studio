"""
Per-source cleaning policy and the quality filters.

The English check is a heuristic, not a language-identification model (none is installed and nothing is
downloaded): the share of the first 20,000 characters' words that are very common English words. It rejects
other languages and non-text; it will let some odd English through and reject some code-heavy threads, which is
why the threshold is lower for informal technical sources. Its rejection rate is reported per source.
"""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass

_STOPWORDS = frozenset(
    "the of and to a in is that it for on with as this are be was you not or if but have can at by from an so do "
    "will would there their what when which has had your they we i".split()
)
_WORD = re.compile(r"[A-Za-z']+")


@dataclass(frozen=True)
class Policy:
    #: Which scrub mode applies (scrub.scrub's `kind`).
    scrub_kind: str
    min_chars: int
    #: Minimum share of common English words; None skips the check (code, specifications).
    min_stopword_ratio: float | None
    #: Reject text whose lines are very long on average (minified or encoded content).
    max_mean_line: int | None = None
    strip_gutenberg: bool = False


POLICIES: dict[str, Policy] = {
    "github_archive": Policy("github", 60, 0.06),
    "ubuntu_irc": Policy("irc", 300, 0.05),
    "project_gutenberg": Policy("generic", 2000, 0.15, strip_gutenberg=True),
    "stackv2_edu_markdown": Policy("code", 100, 0.04, max_mean_line=400),
    "stackv2_edu_python": Policy("code", 100, None, max_mean_line=200),
    "python_enhancement_proposals": Policy("generic", 100, None),
    "wikipedia": Policy("generic", 200, 0.12),
    "pressbooks": Policy("generic", 200, 0.12),
    "libretexts": Policy("generic", 200, 0.12),
    "oercommons": Policy("generic", 200, 0.12),
    "stackexchange": Policy("generic", 100, 0.07),
    "docs": Policy("generic", 100, None),
}


def policy_for(source: str) -> Policy:
    return POLICIES[source.split(":")[0]]


def stopword_ratio(text: str, sample_chars: int = 20_000) -> float:
    words = _WORD.findall(text[:sample_chars].lower())
    if len(words) < 20:
        return 0.0
    return sum(1 for w in words if w in _STOPWORDS) / len(words)


def is_repetitive(text: str) -> bool:
    """Many lines but one of them makes up over 30%: spam, logs, or a template with nothing in it.

    Only lines with real content count: a line of table or list markup ("-", "|", "---") repeats in every
    textbook page with a table and says nothing about the page being junk (found when 8% of LibreTexts
    pages were wrongly dropped by a version that counted them).
    """
    lines = [line.strip() for line in text.split("\n") if sum(c.isalnum() for c in line) >= 3]
    if len(lines) < 10:
        return False
    return Counter(lines).most_common(1)[0][1] / len(lines) > 0.30


def has_long_lines(text: str, mean_limit: int | None) -> bool:
    if "\n" not in text and len(text) > 20_000:
        return True  # one enormous line
    if mean_limit is None:
        return False
    lines = text.split("\n")
    return sum(len(line) for line in lines) / max(1, len(lines)) > mean_limit
