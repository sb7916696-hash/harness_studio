"""
Masks personal data and secrets in training text. Masked values become placeholders the tokenizer
will carry as single tokens: <EMAIL>, <IP>, <MAC>, <SECRET>, <BLOB>, and <user1>, <user2>... for IRC nicks.

What this does NOT do, stated plainly (it is repeated in DATA_QUALITY_REPORT.md): it does not remove
people's names in prose, phone numbers, postal addresses, or secrets written in a shape no pattern
here recognises. It reduces risk; it does not eliminate it.

Reports only ever contain COUNTS and masked context, never the matched values.
"""
from __future__ import annotations

import ipaddress
import math
import re
from collections import Counter

EMAIL_MASK, IP_MASK, MAC_MASK, SECRET_MASK, BLOB_MASK = "<EMAIL>", "<IP>", "<MAC>", "<SECRET>", "<BLOB>"

# A whole key block when its END marker follows (bounded, so a stray BEGIN cannot swallow a document); otherwise
# only the BEGIN line and the base64 lines directly after it. A chat message that merely MENTIONS the header
# must not eat the rest of the log (seen in the first trial run).
_PRIVATE_KEY = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,8000}?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|(?:\r?\n[A-Za-z0-9+/=]{40,})*)"
)

# (name, pattern): shapes of well-known credentials.
_TOKEN_SHAPES: list[tuple[str, re.Pattern[str]]] = [
    ("aws_access_key", re.compile(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b")),
    ("github_token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b")),
    ("slack_token", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_\-]{35}\b")),
    ("stripe_key", re.compile(r"\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b")),
    ("openai_style_key", re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_\-]{20,}\b")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")),
    ("huggingface_token", re.compile(r"\bhf_[A-Za-z0-9]{30,}\b")),
    ("npm_token", re.compile(r"\bnpm_[A-Za-z0-9]{30,}\b")),
]
_URL_CREDENTIALS = re.compile(r"(?<=://)[^\s/:@<>\"']{1,64}:[^\s/@<>\"']{3,128}@")
_ASSIGNMENT = re.compile(
    r"(?i)\b(api[_-]?key|secret(?:[_-]?key)?|token|passwd|password|auth[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\b"
    r"(\s*(?:[:=]|=>)\s*)([\"']?)([A-Za-z0-9/+_\-=.]{12,})\3"
)
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}\b")
_IPV4 = re.compile(r"(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.])")
_IPV6_FULL = re.compile(r"\b(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4}\b")
_MAC = re.compile(r"\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b")
_HEX_LETTER = re.compile(r"[A-Fa-f]")
_BASE64_BLOB = re.compile(r"[A-Za-z0-9+/]{200,}={0,2}")
# A random-looking token with no separator: 24+ letters and digits with BOTH cases and a digit, and the character
# statistics of random data. Words, CamelCase names, hex hashes (one case) and UUIDs (hyphens) do not match. The
# audit's probe found this is the one flagged class with a credential's shape (6 to 10% of flags); the rest are
# links, hyphenated slugs and public values (cache keys, addresses).
_RANDOM_TOKEN = re.compile(r"(?<![A-Za-z0-9_\-+/=.])[A-Za-z0-9]{24,}(?![A-Za-z0-9_\-+/=.])")
ENTROPY_BITS = 4.2


def entropy(token: str) -> float:
    """Shannon entropy in bits per character."""
    total = len(token)
    return -sum((n / total) * math.log2(n / total) for n in Counter(token).values())


def is_random_token(token: str) -> bool:
    """Both cases, scattered digits (two or more separate runs: a CamelCase name has its digits in one place, usually
    at the end) and the entropy of random data. A random token whose digits happen to be one run slips through;
    that is the price of not masking identifiers."""
    return bool(
        re.search(r"[a-z]", token)
        and re.search(r"[A-Z]", token)
        and len(re.findall(r"\d+", token)) >= 2
        and entropy(token) >= ENTROPY_BITS
    )
_MENTION = re.compile(r"(?<![\w/.@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?![\w./(\-])")
# Names that follow an @ in code, not people.
_DECORATORS = frozenset(
    "property staticmethod classmethod dataclass override abstractmethod overload cached_property wraps contextmanager "
    "pytest app router route get post put delete patch param test fixture end media import use include font-face "
    "keyframes charset supports layer tailwind apply vitest jest types typedef param returns return see example "
    "deprecated since version author link inheritdoc todo throws".split()
)
_IRC_LINE = re.compile(r"^\[(\d{1,2}:\d{2}(?::\d{2})?)\] <([^>\s]{1,32})>", re.M)

# Placeholders in documentation are not personal data or secrets, and masking them would damage the very text
# (command examples) the model should learn from. These are kept as they are.
_PLACEHOLDER_EMAIL_DOMAIN = re.compile(
    r"(?:^|\.)(?:example\.(?:com|org|net|edu)|domain\.com|yourdomain\.com|yourcompany\.com|mydomain\.com|company\.com|test\.com|foo\.com|bar\.com|localhost)$"
    r"|\.(?:example|test|invalid|localhost)$", re.I)
_PLACEHOLDER_PASSWORDS = frozenset("password pass passwd pwd secret changeme yourpassword your_password mypassword xxxx xxx user username".split())
#: Widely published public resolvers: technical content, not anyone's personal address.
_WELL_KNOWN_IPS = frozenset("8.8.8.8 8.8.4.4 1.1.1.1 1.0.0.1 9.9.9.9 149.112.112.112 208.67.222.222 208.67.220.220 4.4.4.4".split())


def _is_placeholder_password(password: str) -> bool:
    low = password.lower()
    return low in _PLACEHOLDER_PASSWORDS or low.startswith(("<", "{{", "$", "%", "[")) or set(low) <= set("*x._-")


def _is_personal_ip(text: str) -> bool:
    """True for public addresses; private, loopback, link-local, multicast and unspecified ones are technical content."""
    if text in _WELL_KNOWN_IPS:
        return False
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return False
    return not (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved)


def _mask_assignment(match: re.Match[str]) -> str:
    value = match.group(4)
    # A real credential mixes letters and digits; a long identifier like `some_function_name_here` does not.
    if re.search(r"\d", value) and re.search(r"[A-Za-z]", value) and not value.startswith(("http", "www")):
        return f"{match.group(1)}{match.group(2)}{match.group(3)}{SECRET_MASK}{match.group(3)}"
    return match.group(0)


def scrub_irc(text: str, counts: Counter[str]) -> str:
    """Replaces each nick in an IRC log with <userN>, per document: always in the line header, and, for nicks
    of 3 or more characters, also where another message mentions them (a 1-2 character nick would hit ordinary words)."""
    nicks: dict[str, str] = {}
    for match in _IRC_LINE.finditer(text):
        nicks.setdefault(match.group(2), f"<user{len(nicks) + 1}>")
    if not nicks:
        return text
    long_nicks = sorted((n for n in nicks if len(n) >= 3), key=len, reverse=True)
    mention = re.compile(r"(?<![\w<])(?:" + "|".join(re.escape(n) for n in long_nicks) + r")(?![\w>])") if long_nicks else None

    def repl(match: re.Match[str]) -> str:
        counts["irc_nick"] += 1
        return nicks[match.group(0)]

    out = []
    for line in text.split("\n"):
        header = _IRC_LINE.match(line)
        if header:
            counts["irc_nick"] += 1
            body = line[header.end():]
            out.append(f"[{header.group(1)}] {nicks[header.group(2)]}" + (mention.sub(repl, body) if mention else body))
        else:
            out.append(mention.sub(repl, line) if mention else line)
    return "\n".join(out)


def scrub(text: str, kind: str = "generic") -> tuple[str, Counter[str]]:
    """Masks secrets and personal data. `kind` is "github" (also masks @mentions), "irc" (pseudonymises nicks),
    "code", or "generic". Returns the new text and a count per category."""
    counts: Counter[str] = Counter()

    def sub(pattern: re.Pattern[str], mask: str, name: str, source: str) -> str:
        new, n = pattern.subn(mask, source)
        if n:
            counts[name] += n
        return new

    text = sub(_PRIVATE_KEY, SECRET_MASK, "private_key", text)
    for name, pattern in _TOKEN_SHAPES:
        text = sub(pattern, SECRET_MASK, name, text)
    def mask_url_credentials(match: re.Match[str]) -> str:
        user, _, password = match.group(0)[:-1].partition(":")
        if _is_placeholder_password(password):
            return match.group(0)
        counts["url_credentials"] += 1
        return SECRET_MASK + "@"

    text = _URL_CREDENTIALS.sub(mask_url_credentials, text)
    new, _ = _ASSIGNMENT.subn(_mask_assignment, text)
    assigned = new.count(SECRET_MASK) - text.count(SECRET_MASK)
    if assigned:
        counts["assigned_secret"] += assigned
    text = new

    def mask_email(match: re.Match[str]) -> str:
        if _PLACEHOLDER_EMAIL_DOMAIN.search(match.group(0).rsplit("@", 1)[1]):
            return match.group(0)
        counts["email"] += 1
        return EMAIL_MASK

    text = _EMAIL.sub(mask_email, text)

    def mask_ip(match: re.Match[str]) -> str:
        if _is_personal_ip(match.group(0)):
            counts["public_ipv4"] += 1
            return IP_MASK
        return match.group(0)

    text = _IPV4.sub(mask_ip, text)
    text = sub(_IPV6_FULL, IP_MASK, "ipv6", text)
    def mask_mac(match: re.Match[str]) -> str:
        value = match.group(0)
        # Six two-digit numbers joined by hyphens ("11-13-15-17-19-20") are usually a list or a date range;
        # with hyphens only a group that has a hex letter is taken for a MAC address. Colons are always masked.
        if "-" in value and not _HEX_LETTER.search(value):
            return value
        counts["mac_address"] += 1
        return MAC_MASK

    text = _MAC.sub(mask_mac, text)
    def mask_blob(match: re.Match[str]) -> str:
        # 200+ characters of the base64 alphabet with no space is not natural text, except a run of digits
        # alone (such as the digits of pi).
        value = match.group(0)
        if not value.isdigit():
            counts["base64_blob"] += 1
            return BLOB_MASK
        return value

    text = _BASE64_BLOB.sub(mask_blob, text)

    def mask_random(match: re.Match[str]) -> str:
        if is_random_token(match.group(0)):
            counts["random_token"] += 1
            return SECRET_MASK
        return match.group(0)

    text = _RANDOM_TOKEN.sub(mask_random, text)
    if kind == "github":
        def mention(match: re.Match[str]) -> str:
            if match.group(1).lower() in _DECORATORS:
                return match.group(0)
            counts["mention"] += 1
            return "@user"

        text = _MENTION.sub(mention, text)
    if kind == "irc":
        text = scrub_irc(text, counts)
    return text, counts
