"""
Renders docs/vci-brain/DATA_QUALITY_REPORT.md from the machine-written reports, so no number in it is typed by hand:
vci_brain/data/reports/clean_report.json (what the pipeline did) and clean_audit.json (what an independent
check found in the output).

    python -m vci_brain.data.cleaning.render_report
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
REPORTS = ROOT / "vci_brain" / "data" / "reports"
OUT = ROOT / "docs" / "vci-brain" / "DATA_QUALITY_REPORT.md"

DROPS = [("dropped_unreadable_line", "unreadable line"), ("dropped_license", "license not approved or missing"), ("dropped_language_metadata", "source says not English"),
         ("dropped_short", "too short"), ("dropped_long_lines", "very long lines"), ("dropped_repetitive", "repetitive"), ("dropped_not_english", "not English (heuristic)")]
SCRUB_NAMES = {"email": "email addresses", "public_ipv4": "public IPv4 addresses", "ipv6": "IPv6 addresses", "mac_address": "MAC addresses", "mention": "@mentions (GitHub)",
               "irc_nick": "IRC nicks (pseudonymised)", "assigned_secret": "secrets assigned to a key name", "url_credentials": "credentials in URLs", "base64_blob": "encoded blobs",
               "private_key": "private keys", "aws_access_key": "AWS access keys", "github_token": "GitHub tokens", "jwt": "JSON web tokens", "google_api_key": "Google API keys",
               "openai_style_key": "OpenAI-style keys", "slack_token": "Slack tokens", "stripe_key": "Stripe keys", "huggingface_token": "Hugging Face tokens", "npm_token": "npm tokens"}


def n(value: int | float) -> str:
    return f"{value:,.0f}"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    report = json.loads((REPORTS / "clean_report.json").read_text(encoding="utf-8"))
    audit_path = REPORTS / "clean_audit.json"
    audit = json.loads(audit_path.read_text(encoding="utf-8")) if audit_path.exists() else None
    t, sources = report["totals"], report["per_source"]
    lines: list[str] = []
    w = lines.append

    w("# Data quality report (VCI BRAIN, Phase 4)\n")
    w(f"Generated {report['generated_at'][:10]} from `vci_brain/data/reports/clean_report.json`"
      + (" and `clean_audit.json`" if audit else "") + ". **Every number below is copied by a script from those files**, not typed by hand. "
      "Counts only: no removed text, secret or personal value appears here.\n")

    w("## 1. Overview\n")
    dropped = sum(t.get(k, 0) for k, _ in DROPS)
    w("| | Documents | Characters |\n|---|---|---|")
    w(f"| Read | {n(t['read'])} | {n(t['chars_in'])} |")
    w(f"| Dropped by a quality or license rule | {n(dropped)} | |")
    w(f"| Dropped as exact duplicates | {n(t.get('dropped_exact_duplicate', 0))} | |")
    w(f"| Dropped as near duplicates | {n(t.get('dropped_near_duplicate', 0))} | |")
    w(f"| **Kept** | **{n(t['kept'])}** | **{n(t['chars_kept'])}** |")
    w(f"| of which share-alike licensed | {n(t.get('kept_share_alike', 0))} | {n(t.get('chars_kept_share_alike', 0))} |")
    w(f"| of which validation split (1%) | {n(t.get('kept_validation', 0))} | |")
    w(f"\nKept characters are {100 * t['chars_kept'] / max(1, t['chars_in']):.0f}% of the characters read (masking replaces text with short placeholders, so this is not purely what was dropped). "
      f"Run time {report['seconds']:.0f} s. At about 4 characters per token the kept text is roughly {t['chars_kept'] / 4e9:.2f}B tokens; the real count comes from the tokenizer.\n")

    w("## 2. Per source\n")
    w("| Source | Read | Kept | License | Language/short/repetitive/other | Exact dup | Near dup | Kept characters | Share-alike kept |\n|---|---|---|---|---|---|---|---|---|")
    for name, e in sources.items():
        s = e["stats"]
        other = sum(s.get(k, 0) for k, _ in DROPS if k != "dropped_license")
        w(f"| {name} | {n(s.get('read', 0))} | {n(s.get('kept', 0))} | {n(s.get('dropped_license', 0))} | {n(other)} | {n(s.get('dropped_exact_duplicate', 0))} | {n(s.get('dropped_near_duplicate', 0))} | {n(s.get('chars_kept', 0))} | {n(s.get('kept_share_alike', 0))} |")

    w("\n### Why documents were dropped (all sources)\n")
    w("| Reason | Documents |\n|---|---|")
    for key, label in DROPS:
        if t.get(key):
            w(f"| {label} | {n(t[key])} |")
    w(f"| exact duplicate | {n(t.get('dropped_exact_duplicate', 0))} |\n| near duplicate | {n(t.get('dropped_near_duplicate', 0))} |")
    w(f"\n{n(t.get('duplicate_of_another_source', 0))} of the duplicates repeat a document kept from a different source (the curated and reference source is kept).\n")

    w("## 3. Personal data and secrets masked\n")
    w("| Category | Replacements |\n|---|---|")
    for key, value in sorted(report["scrubbed_totals"].items(), key=lambda kv: -kv[1]):
        w(f"| {SCRUB_NAMES.get(key, key)} | {n(value)} |")
    w("\nExamples of masked context (after masking), one per source and kind, are in `clean_report.json` under `examples_after_masking`.\n")

    if audit:
        w("## 4. Independent audit of the output\n")
        at = audit["totals"]
        findings = {k: v for k, v in at.items() if k.startswith(("invariant_", "residual_"))}
        w(f"The audit re-read all {n(at['documents'])} kept documents in {audit['shards']} shards ({audit['seconds']:.0f} s).\n")
        w(f"- Invariants (non-empty text, recognised license, valid split, unique id): **{'all hold' if not findings and not audit['invariant_duplicate_ids'] else 'VIOLATIONS: ' + json.dumps(findings) + f', duplicate ids {audit['invariant_duplicate_ids']}'}**.")
        w(f"- Running the scrubber again over the output found: **{json.dumps({k: v for k, v in findings.items() if k.startswith('residual_')}) if any(k.startswith('residual_') for k in findings) else 'nothing left to mask'}**.")
        w(f"- High-entropy tokens (24+ characters mixing letters and digits, over 4.2 bits per character): **{n(at.get('high_entropy_tokens', 0))}** in {n(at['characters'])} characters. "
          "This detector is a heuristic with false positives (identifiers, encoded names, hashes in an unusual alphabet); a rate per million characters, per source, is given so that a source that stands out can be examined.\n")
        w("| Source | Documents | Characters | High-entropy tokens per million characters |\n|---|---|---|---|")
        for name, e in sorted(audit["per_source"].items()):
            w(f"| {name} | {n(e['counts'].get('documents', 0))} | {n(e['counts'].get('characters', 0))} | {e['high_entropy_per_million_chars']} |")
        w("\n### Licenses in the kept documents\n")
        lic: dict[str, int] = {}
        for e in audit["per_source"].values():
            for k, v in e["licenses"].items():
                lic[k] = lic.get(k, 0) + v
        w("| License | Documents |\n|---|---|")
        for k, v in sorted(lic.items(), key=lambda kv: -kv[1])[:25]:
            w(f"| {k} | {n(v)} |")

    w("\n## 5. What this cleaning does NOT do\n")
    w("- It does **not** remove people's names in prose, phone numbers, postal addresses, or personal details written in words.\n"
      "- It does **not** recognise a secret whose shape no pattern knows, nor an assigned value shorter than 12 characters. The entropy check in section 4 is the second line, and it is a heuristic.\n"
      "- It masks some harmless things: version-like dotted numbers that are valid public addresses, and names that look like an email (for example `package@3.11.rb`). It keeps placeholders in documentation (`user:password@host`, `user@example.com`, widely published DNS addresses).\n"
      "- Near-duplicate detection hashes only the first 3,000 word 5-grams of a document, and compares each member of a candidate bucket with the bucket's first member only.\n"
      "- The English check is a word-frequency heuristic, not a language-identification model.\n"
      "- Documents under a license this pipeline does not recognise are dropped, not guessed; the licenses that were dropped are listed in `clean_report.json` (`dropped_license_values`), so you can decide whether to approve any of them.\n"
      "- Reducing risk is not eliminating it: the Common Pile's own license metadata can be wrong for some documents, and nothing here can detect that.\n")
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("wrote", OUT)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
