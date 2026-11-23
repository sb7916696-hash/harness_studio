"""Tests for the data cleaning steps: normalisation, licenses, scrubbing, filters, deduplication and the
pipeline end to end on a small dataset whose correct outcome is known."""
from __future__ import annotations

import gzip
import json
import random

import numpy as np
import pytest

from vci_brain.data.cleaning.dedup import AGREEMENT, find_duplicates, signature
from vci_brain.data.cleaning.filters import has_long_lines, is_repetitive, stopword_ratio
from vci_brain.data.cleaning.normalize import BLUE_OAK_PATH, normalize_license, normalize_text, strip_gutenberg
from vci_brain.data.cleaning.pipeline import InputFile, iter_jsonl_gz, run_pipeline
from vci_brain.data.cleaning.scrub import scrub

# BLOCKED BY RESOURCE (not a logic failure): the vendored Blue Oak Council list (vci_brain/data/cleaning/blue_oak.json) was lost and can only be
# re-obtained by downloading https://blueoakcouncil.org/list.json, which needs the user's approval. Tests that judge a licence need it.
needs_blue_oak = pytest.mark.skipif(not BLUE_OAK_PATH.exists(), reason="blocked by missing resource: vci_brain/data/cleaning/blue_oak.json (official Blue Oak Council list, re-download needs user approval)")

# Fake credentials are assembled from pieces so this file itself holds no complete secret-shaped string.
AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE"
GH_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
SLACK = "xoxb-" + "123456789012-abcdefghijklmnop"
SK_KEY = "sk-" + "proj-abcdefghijklmnopqrstuvwxyz0123456789"


def english(sentences: int, seed: int) -> str:
    """Distinct English-looking prose: common function words around invented content words."""
    rng = random.Random(seed)
    nouns = [f"{rng.choice(['alpha', 'delta', 'sigma', 'omega', 'kappa', 'theta'])}{rng.randrange(10_000)}" for _ in range(400)]
    return " ".join(
        f"The {rng.choice(nouns)} of the {rng.choice(nouns)} is that it can be used for the {rng.choice(nouns)} and the {rng.choice(nouns)}."
        for _ in range(sentences)
    )


# ---- normalisation -------------------------------------------------------------------------------------------


def test_normalize_text_fixes_newlines_controls_and_blank_runs():
    raw = "a\r\nb\rc\x00d​e  \n\n\n\n\n\nf"
    # CRLF and CR become newlines; the control and zero-width characters go; trailing spaces go; 6 blank lines become 2.
    assert normalize_text(raw) == "a\nb\ncde\n\n\nf"
    assert normalize_text("é") == "é"  # NFC: e + combining acute becomes one character


def test_gutenberg_header_and_footer_are_removed_only_when_present():
    book = "License text\n*** START OF THE PROJECT GUTENBERG EBOOK MOBY ***\nCall me Ishmael.\n*** END OF THE PROJECT GUTENBERG EBOOK MOBY ***\nlicense again"
    text, changed = strip_gutenberg(book)
    assert changed and text.strip() == "Call me Ishmael."
    plain, changed = strip_gutenberg("Just a story.")
    assert not changed and plain == "Just a story."


# ---- licenses ------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "value, spdx, share_alike, allowed",
    [
        ("Creative Commons - Attribution Share-Alike - https://creativecommons.org/licenses/by-sa/4.0/", "CC-BY-SA-4.0", True, True),
        ("Creative Commons - Attribution Share-Alike - https://creativecommons.org/licenses/by-sa/2.5/", "CC-BY-SA-2.5", True, True),
        ("Creative Commons - Attribution - https://creativecommons.org/licenses/by/3.0/", "CC-BY-3.0", False, True),
        ("Creative Commons Zero - Public Domain - https://creativecommons.org/publicdomain/zero/1.0/", "CC0-1.0", False, True),
        ("Public Domain", "Public-Domain", False, True),
        ("mit", "MIT", False, True),
        ("MIT", "MIT", False, True),
        ("apache-2.0", "Apache-2.0", False, True),
        ("MIT,Apache-2.0", "MIT AND Apache-2.0", False, True),
        ("", "UNKNOWN", False, False),
        (None, "UNKNOWN", False, False),
        ("GPL-3.0", "UNKNOWN", False, False),
        ("MPL-2.0", "UNKNOWN", False, False),  # not on the Blue Oak list
        # On the Blue Oak list (so recognised), found in the first full run's dropped licenses:
        ("MIT-0", "MIT-0", False, True),
        ("BSD-3-Clause-Clear", "BSD-3-Clause-Clear", False, True),
        ("MS-PL", "MS-PL", False, True),
        ("UPL-1.0", "UPL-1.0", False, True),
        ("ECL-2.0", "ECL-2.0", False, True),
        ("BSD-2-Clause,BSD-2-Clause-Views", "BSD-2-Clause AND BSD-2-Clause-Views", False, True),
        # Rated "Lead" by the Blue Oak Council: on the list but not recommended, so not used.
        ("WTFPL", "WTFPL", False, False),
        ("Vim", "Vim", False, False),
        # LibreTexts' long form of GFDL: approved with that source, copyleft.
        ("GNU Free Documentation License", "GFDL", True, True),
        ("MIT,GPL-3.0", "MIT AND UNKNOWN", False, False),
        ("Creative Commons - NonCommercial - https://creativecommons.org/licenses/by-nc/4.0/", "CC-BY-NC-4.0", False, False),
    ],
)
@needs_blue_oak
def test_license_normalisation(value, spdx, share_alike, allowed):
    lic = normalize_license(value)
    assert (lic.spdx, lic.share_alike, lic.allowed) == (spdx, share_alike, allowed)
    assert lic.original == ("" if value is None else str(value))  # the original string is always kept


@needs_blue_oak
def test_the_vendored_blue_oak_list_is_complete_and_documented():
    from vci_brain.data.cleaning.normalize import BLUE_OAK, _BLUE_OAK_FILE

    assert _BLUE_OAK_FILE["source"].startswith("https://blueoakcouncil.org") and _BLUE_OAK_FILE["fetched"] and _BLUE_OAK_FILE["list_version"]
    assert len(BLUE_OAK) > 200
    assert {tier for _, tier in BLUE_OAK.values()} == {"Model", "Gold", "Silver", "Bronze", "Lead"}
    assert not any(key.startswith(("gpl", "cc-by")) for key in BLUE_OAK)  # copyleft and Creative Commons are handled separately


# ---- scrubbing -----------------------------------------------------------------------------------------------


def test_secrets_are_masked_and_none_survive():
    text = "\n".join([
        f"aws = {AWS_KEY}", f"gh {GH_TOKEN}", f"slack {SLACK}", f"key {SK_KEY}",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabcdef\n-----END RSA PRIVATE KEY-----",
        "git clone https://deploy:hunter2hunter2@example.org/repo.git",
        'api_key = "abcd1234efgh5678ijkl9012"', "password: Zx9Qw8Er7Ty6Ui5Op4A",
    ])
    out, counts = scrub(text, "generic")
    for secret in (AWS_KEY, GH_TOKEN, SLACK, SK_KEY, "MIIEowIBAAKCAQEA", "hunter2hunter2", "abcd1234efgh5678ijkl9012", "Zx9Qw8Er7Ty6Ui5Op4A"):
        assert secret not in out
    assert out.count("<SECRET>") >= 8
    assert counts["private_key"] == 1 and counts["aws_access_key"] == 1 and counts["github_token"] == 1 and counts["url_credentials"] == 1
    assert 'api_key = "<SECRET>"' in out  # the variable name stays, only the value goes


def test_an_identifier_is_not_mistaken_for_a_secret():
    text = "token = some_function_name_here_and_more\npassword = get_password_from_environment_variable"
    out, counts = scrub(text, "code")
    assert out == text and counts["assigned_secret"] == 0


def test_the_known_limit_on_short_assigned_values():
    # A value under 12 characters is not recognised as a credential (too many ordinary words and numbers look
    # like that). This is a limitation of the cleaning, recorded in DATA_QUALITY_REPORT.md.
    assert scrub("password = hunter2", "code")[0] == "password = hunter2"
    assert scrub("password = Zx9Qw8Er7Ty6", "code")[0] == "password = <SECRET>"


def test_emails_macs_and_public_ips_are_masked_but_private_addresses_are_kept():
    text = "mail bob.smith+x@mail.company-name.io from 93.184.216.34 and 192.168.1.20, 10.0.0.1, 127.0.0.1, mac 00:1A:2B:3C:4D:5E, v6 2001:0db8:0000:0000:0000:ff00:0042:8329"
    out, counts = scrub(text, "generic")
    assert "bob.smith" not in out and "<EMAIL>" in out
    assert "93.184.216.34" not in out and "<IP>" in out
    assert all(keep in out for keep in ("192.168.1.20", "10.0.0.1", "127.0.0.1"))
    assert "00:1A:2B:3C:4D:5E" not in out and "<MAC>" in out
    assert "2001:0db8" not in out
    assert counts["email"] == 1 and counts["public_ipv4"] == 1 and counts["mac_address"] == 1


def test_placeholders_in_documentation_are_left_alone():
    # tldr-style command examples: masking these would damage the text the model should learn from.
    text = ("{{mysql://user:password@host/database}} mail {{user@example.com}} or you@yourdomain.com "
            "dns 8.8.8.8 and 1.1.1.1, pi 3." + "14159265358979323846" * 12)
    out, counts = scrub(text, "generic")
    assert out == text and not counts


def test_real_looking_values_next_to_placeholders_are_still_masked():
    out, counts = scrub("https://deploy:hunter2hunter2@db.internal-corp.io/x and ceo@mailhost.io", "generic")
    assert "hunter2hunter2" not in out and "ceo@mailhost.io" not in out
    assert counts["url_credentials"] == 1 and counts["email"] == 1


def test_a_random_mixed_case_token_is_masked_and_ordinary_long_strings_are_not():
    random_token = "k9Zx2Qw7Er5Ty3Ui1Op8As6Df4Gh0Jl"
    out, counts = scrub(f"the value is {random_token} ok", "generic")
    assert random_token not in out and "<SECRET>" in out and counts["random_token"] == 1
    keep = [
        "SomeVeryLongClassNameForTestingPurposes2",        # CamelCase identifier: low entropy
        "0123456789abcdef0123456789abcdef01234567",         # hex hash: one case
        "123e4567-e89b-12d3-a456-426614174000",             # UUID: hyphens
        "configuration_management_service_handler_v2",      # snake case words
        "https://example.test/Ab12Cd34Ef56Gh78Ij90Kl12Mn34",  # inside a link: the slash joins it to the URL
        "the-quick-brown-fox-jumps-over-the-lazy-dog-1",   # hyphenated slug
    ]
    for text in keep:
        assert scrub(text, "generic")[0] == text, text


def test_a_list_of_numbers_is_not_a_mac_address_but_real_ones_are_masked():
    kept = "Items 3-11-13-15-17-19-20-21 are reversed, and 11-13-15-17-19-20 too."
    assert scrub(kept, "generic")[0] == kept
    out, counts = scrub("nic 00-1A-2B-3C-4D-5E and 12:34:56:78:9a:bc", "generic")
    assert out == "nic <MAC> and <MAC>" and counts["mac_address"] == 2


def test_mentioning_a_private_key_header_does_not_swallow_the_rest_of_the_text():
    text = 'the first line is "-----BEGIN RSA PRIVATE KEY-----" in the file.\nthen run the installer and reboot.'
    out, _ = scrub(text, "generic")
    assert "then run the installer and reboot." in out
    # A real block is still masked completely, including when its END marker is missing but its lines follow.
    body = "\n".join(["MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789ABCD"] * 3)
    block = f"intro\n-----BEGIN RSA PRIVATE KEY-----\n{body}\nafter"
    out2, counts = scrub(block, "generic")
    assert "MIIEowIBAAKCAQEA" not in out2 and out2.endswith("after") and counts["private_key"] == 1


def test_a_long_encoded_blob_is_replaced():
    out, counts = scrub("data:image/png;base64," + "QUJD" * 100 + " end", "generic")
    assert "<BLOB>" in out and counts["base64_blob"] == 1


def test_mentions_are_masked_for_github_threads_but_decorators_and_scopes_survive():
    text = "thanks @octocat, cc @some-user! use @property and @pytest.fixture and import @angular/core"
    out, counts = scrub(text, "github")
    assert "octocat" not in out and "some-user" not in out and counts["mention"] == 2
    assert "@property" in out and "@pytest.fixture" in out and "@angular/core" in out
    # Not applied outside GitHub threads.
    assert "@octocat" in scrub(text, "generic")[0]


def test_irc_nicks_are_pseudonymised_in_headers_and_mentions_consistently():
    log = "[08:53] <Riddell> happy monday\n[08:55] <shadeslayer> hi Riddell, welcome\n[09:00] <Riddell> thanks shadeslayer\n[09:01] <al> ok"
    out, counts = scrub(log, "irc")
    assert "Riddell" not in out and "shadeslayer" not in out
    assert out.splitlines()[0] == "[08:53] <user1> happy monday"
    assert out.splitlines()[1] == "[08:55] <user2> hi <user1>, welcome"
    assert out.splitlines()[2] == "[09:00] <user1> thanks <user2>"
    assert out.splitlines()[3] == "[09:01] <user3> ok"  # a 2-character nick is replaced in its header only


def test_scrubbing_text_with_nothing_to_scrub_changes_nothing_and_a_second_pass_is_stable():
    clean = "Install the package with pip, then run the tests. Nothing sensitive is here: 192.168.0.1 is private."
    assert scrub(clean, "generic")[0] == clean
    dirty = f"mail a@b.mailhost.io key {AWS_KEY} ip 1.2.3.4"
    once = scrub(dirty, "generic")[0]
    assert scrub(once, "generic")[0] == once


# ---- filters -------------------------------------------------------------------------------------------------


def test_the_english_check_separates_english_from_other_languages_and_code():
    assert stopword_ratio(english(10, 1)) > 0.3
    spanish = "El gobierno de la ciudad anunció que las escuelas permanecerán cerradas durante toda la semana debido a las fuertes lluvias que afectan a la región. " * 5
    assert stopword_ratio(spanish) < 0.12
    german = "Die Regierung der Stadt hat angekündigt, dass die Schulen wegen des starken Regens die ganze Woche geschlossen bleiben werden und alle Kinder zu Hause bleiben. " * 5
    assert stopword_ratio(german) < 0.12
    assert stopword_ratio("x = 1\n" * 100) == 0.0
    assert stopword_ratio("too short") == 0.0


def test_repetitive_and_long_line_detection():
    assert is_repetitive("spam line\n" * 20 + "one\ntwo")
    assert not is_repetitive("\n".join(f"line {i}" for i in range(30)))
    assert not is_repetitive("a\nb\nc")
    # Table and list markup repeated through a page is not repetitive content (LibreTexts pages were wrongly dropped).
    page = "-\n" * 20 + "\n".join(f"Real sentence number {i} about chemistry" for i in range(20))
    assert not is_repetitive(page)
    assert is_repetitive("buy now cheap pills\n" * 20 + "x")
    assert has_long_lines("x" * 25_000, None)
    assert has_long_lines(("y" * 600 + "\n") * 3, 400)
    assert not has_long_lines("short\nlines\nonly", 400)


# ---- deduplication -------------------------------------------------------------------------------------------


def test_signatures_are_deterministic_and_track_similarity():
    base = english(14, 7)
    again = signature(base)
    assert np.array_equal(signature(base), again)  # no hidden randomness between calls
    words = base.split(" ")
    edited = " ".join(w if i not in (40, 120) else w + "x" for i, w in enumerate(words))
    unrelated = english(14, 99)
    near = float((signature(base) == signature(edited)).mean())
    far = float((signature(base) == signature(unrelated)).mean())
    assert near >= AGREEMENT and far < 0.3, (near, far)
    assert signature("only a few words here") is None


def test_find_duplicates_keeps_the_best_ranked_copy_and_labels_the_rest():
    a = english(14, 7)
    near = " ".join(w if i != 60 else w + "x" for i, w in enumerate(a.split(" ")))
    texts = [a, a, near, english(14, 99)]
    from vci_brain.data.cleaning.dedup import exact_key

    exact = np.array([exact_key(t) for t in texts], dtype=np.uint64)
    sigs = np.array([signature(t) for t in texts], dtype=np.uint32)
    has = np.ones(4, dtype=bool)
    result = find_duplicates(exact, sigs, has, rank=np.array([0, 1, 2, 3]))
    assert result.verdict.tolist() == [0, 1, 2, 0]
    assert result.kept_instead.tolist() == [-1, 0, 0, -1]
    # Reverse the ranking: the copy that was dropped first is now the one that survives.
    flipped = find_duplicates(exact, sigs, has, rank=np.array([2, 1, 0, 3]))
    assert flipped.verdict[2] == 0 and flipped.verdict[0] != 0


# ---- reading -------------------------------------------------------------------------------------------------


def write_gz(path, docs, cut_last_bytes: int = 0):
    data = gzip.compress("".join(json.dumps(d) + "\n" for d in docs).encode())
    path.write_bytes(data[: len(data) - cut_last_bytes] if cut_last_bytes else data)


def test_a_truncated_download_still_yields_its_complete_documents(tmp_path):
    docs = [{"text": english(40, i), "metadata": {}} for i in range(30)]
    full = tmp_path / "full.gz"
    cut = tmp_path / "cut.gz"
    write_gz(full, docs)
    data = full.read_bytes()
    cut.write_bytes(data[: int(len(data) * 0.6)])
    read = [d for d in iter_jsonl_gz(cut) if d is not None]
    assert 0 < len(read) < 30
    assert read[0]["text"] == docs[0]["text"]  # the documents that were read are intact


@needs_blue_oak
def test_a_programming_language_in_the_language_field_is_not_a_human_language(tmp_path):
    # Stack-Edu records say language "Python" or "Markdown"; treating that as a human language dropped every document.
    lic = "MIT"
    path = tmp_path / "code.gz"
    code = "\n".join(f"def add{i}(a, b):\n    return a + b + {i}" for i in range(12))  # varied: identical lines would be rejected as repetitive
    write_gz(path, [{"text": code, "metadata": {"license": lic, "language": "Python"}}])
    report = run_pipeline([InputFile("code", "stackv2_edu_python", "jsonl", path, 1)], tmp_path / "out", workers=1, log=lambda m: None)
    stats = report["per_source"]["stackv2_edu_python"]["stats"]
    assert stats.get("dropped_language_metadata", 0) == 0 and stats["kept"] == 1


def test_a_document_the_source_labels_as_another_language_is_dropped(tmp_path):
    sa = "Creative Commons - Attribution Share-Alike - https://creativecommons.org/licenses/by-sa/4.0/"
    path = tmp_path / "books.gz"
    write_gz(path, [{"text": english(20, 3), "metadata": {"license": sa, "language": "en"}},
                    {"text": english(20, 4), "metadata": {"license": sa, "language": "fr"}}])
    report = run_pipeline([InputFile("books", "wikipedia", "jsonl", path, 2)], tmp_path / "out", workers=1, log=lambda m: None)
    stats = report["per_source"]["wikipedia"]["stats"]
    assert stats["dropped_language_metadata"] == 1 and stats["kept"] == 1


# ---- the whole pipeline on a dataset with a known right answer ------------------------------------------------


@needs_blue_oak
def test_pipeline_end_to_end(tmp_path):
    prose = english(14, 7)
    near = " ".join(w if i != 60 else w + "x" for i, w in enumerate(prose.split(" ")))
    other = english(14, 99)
    spanish = "El gobierno de la ciudad anunció que las escuelas permanecerán cerradas durante toda la semana debido a las fuertes lluvias. " * 6
    sa = "Creative Commons - Attribution Share-Alike - https://creativecommons.org/licenses/by-sa/4.0/"
    with_email = prose.replace("The ", "Contact alice@mailhost.io. The ", 1) + " " + prose[:50]

    def doc(text, license_value=sa):
        return {"text": text, "metadata": {"license": license_value}}

    wiki = tmp_path / "wiki.gz"
    write_gz(wiki, [doc(with_email), doc(prose), doc(near), doc("Hi"), doc(other, "GPL-3.0"), doc(spanish), doc(other)])
    irc_log = "\n".join(f"[08:{i:02d}] <{'Riddell' if i % 2 else 'shadeslayer'}> the build of the package is failing and the log says that it is not able to find the file for the test {i}" for i in range(8))
    irc = tmp_path / "irc.gz"
    write_gz(irc, [doc(irc_log, "Public Domain"), doc(other, "Public Domain")])  # the second repeats a Wikipedia document

    inputs = [InputFile("wiki", "wikipedia", "jsonl", wiki, 2), InputFile("irc", "ubuntu_irc", "jsonl", irc, 1)]
    report = run_pipeline(inputs, tmp_path / "out", workers=1, log=lambda m: None)

    w = report["per_source"]["wikipedia"]["stats"]
    assert (w["read"], w["dropped_license"], w["dropped_short"], w["dropped_not_english"]) == (7, 1, 1, 1)
    assert w["kept_before_dedup"] == 4
    # The email-bearing document, the plain one and the near copy all describe the same text, as does nothing else.
    assert w["dropped_exact_duplicate"] + w["dropped_near_duplicate"] >= 1
    assert w["kept"] == w["kept_before_dedup"] - w["dropped_exact_duplicate"] - w["dropped_near_duplicate"]
    i = report["per_source"]["ubuntu_irc"]["stats"]
    assert i["read"] == 2 and i["kept_before_dedup"] == 2
    assert i["dropped_exact_duplicate"] == 1 and i["duplicate_of_another_source"] == 1  # the Wikipedia copy wins
    assert i["kept"] == 1

    shards = list((tmp_path / "out" / "clean").rglob("*.jsonl.gz"))
    kept = [json.loads(line) for shard in shards for line in gzip.open(shard, "rt", encoding="utf-8")]
    blob = json.dumps(kept)
    assert "alice@mailhost.io" not in blob and "Riddell" not in blob and "shadeslayer" not in blob
    assert all(d["split"] in ("train", "validation") and d["license"] for d in kept)
    assert {d["license"] for d in kept if d["source"] == "wikipedia"} == {"CC-BY-SA-4.0"}
    assert all(d["share_alike"] for d in kept if d["source"] == "wikipedia") and not any(d["share_alike"] for d in kept if d["source"] == "ubuntu_irc")
    assert report["scrubbed_totals"].get("email", 0) >= 1 and report["scrubbed_totals"].get("irc_nick", 0) >= 8
    assert "alice" not in json.dumps(report)  # the report holds counts and masked context, never the values
