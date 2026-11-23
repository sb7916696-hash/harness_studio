"""
Text normalisation and per-document license normalisation.

Licenses: every document's declared license string is mapped to a canonical label and a share-alike flag,
and the original string is kept. A document whose license cannot be recognised is NOT kept: the rule is
"license kept per document", so an unverifiable one is dropped and counted.
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path

# C0 control characters except tab and newline, plus DEL and the C1 range.
_CONTROL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_TRAILING_SPACE = re.compile(r"[ \t]+\n")
_BLANK_RUN = re.compile(r"\n{4,}")
_ZERO_WIDTH = re.compile("[​‌‍⁠﻿]")


def normalize_text(text: str) -> str:
    """NFC, unix newlines, no control or zero-width characters, no trailing spaces, blank runs capped."""
    text = unicodedata.normalize("NFC", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _ZERO_WIDTH.sub("", _CONTROL.sub("", text))
    text = _TRAILING_SPACE.sub("\n", text)
    return _BLANK_RUN.sub("\n\n\n", text).strip()


_GUTENBERG_START = re.compile(r"\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG EBOOK[^\n]*\n", re.I)
_GUTENBERG_END = re.compile(r"\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG EBOOK", re.I)


def strip_gutenberg(text: str) -> tuple[str, bool]:
    """Removes the Project Gutenberg license header and footer when their markers are present."""
    start, end = _GUTENBERG_START.search(text), _GUTENBERG_END.search(text)
    changed = False
    if start:
        text, changed = text[start.end():], True
        end = _GUTENBERG_END.search(text)
    if end:
        text, changed = text[: end.start()], True
    return text, changed


# ---- licenses ----------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class License:
    spdx: str
    share_alike: bool
    allowed: bool
    original: str


_PERMISSIVE = {
    "mit": "MIT", "apache-2.0": "Apache-2.0", "apache 2.0": "Apache-2.0", "bsd-2-clause": "BSD-2-Clause",
    "bsd-3-clause": "BSD-3-Clause", "isc": "ISC", "unlicense": "Unlicense", "0bsd": "0BSD", "cc0-1.0": "CC0-1.0",
    "zlib": "Zlib", "bsl-1.0": "BSL-1.0", "blueoak-1.0.0": "BlueOak-1.0.0", "python-2.0": "Python-2.0",
    "psf-2.0": "PSF-2.0", "postgresql": "PostgreSQL", "x11": "X11", "artistic-2.0": "Artistic-2.0",
    "public domain": "Public-Domain", "public-domain": "Public-Domain", "cc-by-4.0": "CC-BY-4.0",
    "cc-by-3.0": "CC-BY-3.0", "cc-by-sa-4.0": "CC-BY-SA-4.0", "cc-by-sa-3.0": "CC-BY-SA-3.0",
    "cc-by-sa-2.5": "CC-BY-SA-2.5", "gfdl": "GFDL",
}
_CC_URL = re.compile(r"creativecommons\.org/(licenses|publicdomain)/([a-z\-]+)/([0-9.]+)", re.I)

# The Blue Oak Council licence list (vendored in blue_oak.json with its source, date and version). The GitHub and
# Stack-Edu sources say they kept only repositories whose licences are on it, so a licence is recognised if it is
# on the list, and allowed unless it is rated "Lead" (the list's own lowest rating, which it does not recommend).
BLUE_OAK_PATH = Path(__file__).with_name("blue_oak.json")
_BLUE_OAK_CACHE: tuple[dict, dict[str, tuple[str, str]]] | None = None


def _load_blue_oak() -> tuple[dict, dict[str, tuple[str, str]]]:
    """Loads the vendored list on first use (not at import, so the rest of this module works without it). A missing file is an error, never an empty list:
    without the list a licence cannot be judged, and guessing would let a wrong licence through."""
    global _BLUE_OAK_CACHE
    if _BLUE_OAK_CACHE is None:
        if not BLUE_OAK_PATH.exists():
            raise FileNotFoundError(f"{BLUE_OAK_PATH} is missing: it is the vendored Blue Oak Council licence list (https://blueoakcouncil.org/list.json). It must be downloaded once from the official source; it is not fabricated here.")
        raw = json.loads(BLUE_OAK_PATH.read_text(encoding="utf-8"))
        _BLUE_OAK_CACHE = (raw, {k.lower(): (k, tier) for k, tier in raw["licenses"].items()})
    return _BLUE_OAK_CACHE


def __getattr__(name: str):  # BLUE_OAK and _BLUE_OAK_FILE stay importable names, loaded on first access
    if name == "_BLUE_OAK_FILE":
        return _load_blue_oak()[0]
    if name == "BLUE_OAK":
        return _load_blue_oak()[1]
    raise AttributeError(name)


BLUE_OAK_DISALLOWED_TIERS = frozenset({"Lead"})


def _one(token: str) -> License:
    raw = token.strip()
    low = raw.lower()
    cc = _CC_URL.search(raw)
    if cc:
        kind, variant, version = cc.group(1).lower(), cc.group(2).lower(), cc.group(3)
        if kind == "publicdomain" and variant in ("zero", "cc0"):
            return License("CC0-1.0", False, True, raw)
        label = "CC-" + variant.upper() + "-" + version
        # No NonCommercial or NoDerivatives: those were never part of the approved sources.
        return License(label, "sa" in variant.split("-"), variant in ("by", "by-sa"), raw)
    # GFDL: LibreTexts labels it with the long name; it is copyleft (share-alike) and was approved with that source.
    if low.startswith(("gnu free documentation license", "gfdl")):
        return License("GFDL", True, True, raw)
    blue_oak = _load_blue_oak()[1]
    if low in blue_oak:
        spdx, tier = blue_oak[low]
        return License(spdx, False, tier not in BLUE_OAK_DISALLOWED_TIERS, raw)
    if low in _PERMISSIVE:
        spdx = _PERMISSIVE[low]
        return License(spdx, spdx in ("CC-BY-SA-4.0", "CC-BY-SA-3.0", "CC-BY-SA-2.5", "GFDL"), True, raw)
    if "public domain" in low:
        return License("Public-Domain", False, True, raw)
    if low.startswith("creative commons zero"):
        return License("CC0-1.0", False, True, raw)
    return License("UNKNOWN", False, False, raw)


def normalize_license(value: object) -> License:
    """Maps one declared license string (or a comma-separated list: all must be allowed) to a License."""
    raw = "" if value is None else str(value)
    if not raw.strip():
        return License("UNKNOWN", False, False, raw)
    # Stack v2 joins several detected licenses with commas; Creative Commons strings contain no commas.
    parts = [p for p in re.split(r",\s*(?![^()]*\))", raw) if p.strip()]
    found = [_one(p) for p in parts]
    spdx = " AND ".join(dict.fromkeys(f.spdx for f in found))
    return License(spdx, any(f.share_alike for f in found), all(f.allowed for f in found), raw)
