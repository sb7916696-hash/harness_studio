"""
The approved general-language data sources for VCI BRAIN (docs/vci-brain/DATA_LICENSES.md).

Approved by the user on 2026-11-12: Bundle 1 (permissive and public domain) and Bundle 2 (adds share-alike
sources). Anything not listed here is not downloaded.

The files come from the per-source Common Pile repositories, NOT from the consolidated
`comma_v0.1_training_dataset`: the sample check on 2026-11-12 showed the consolidated files hold only
`{"text": ...}`, while the per-source files carry `metadata.license` for every document.

Sizes follow what was approved (about 1.7 GB of dataset files). Where a file is large, only the first
`byte_limit` bytes are fetched (an HTTP range request); a truncated gzip file still holds complete
documents up to the cut, and the manifest records that it is truncated.
"""
from __future__ import annotations

from dataclasses import dataclass

MB = 1_000_000


@dataclass(frozen=True)
class RemoteFile:
    source: str
    repo: str
    path: str
    bundle: int
    declared_license: str
    license_source: str
    #: Fetch only the first N bytes (None: the whole file).
    byte_limit: int | None = None

    @property
    def url(self) -> str:
        return f"https://huggingface.co/datasets/{self.repo}/resolve/main/{self.path}"


PER_DOC = "per-document metadata.license (verified in a 1 MB sample, 2026-11-12)"


def _gh() -> list[RemoteFile]:
    # Three different files, so the sample is not one slice of one file.
    return [
        RemoteFile("github_archive", "common-pile/github_archive_filtered", f"gharchive-dolma-{i}.json.gz", 1,
                   "repository licenses on the Blue Oak Council list (dataset card)", PER_DOC + "; also license_source", 70 * MB)
        for i in ("0000", "0009", "0018")
    ]


def _irc() -> list[RemoteFile]:
    return [
        RemoteFile("ubuntu_irc", "common-pile/ubuntu_irc", f"raw/documents/{i}_ubuntu.jsonl.gz", 1,
                   "Public Domain (dataset card)", PER_DOC, 7 * MB)
        # raw/documents holds files 00000 to 00007 only; four spread across them.
        for i in ("00000", "00003", "00005", "00007")
    ]


def _gutenberg() -> list[RemoteFile]:
    return [
        RemoteFile("project_gutenberg", "common-pile/project_gutenberg", f"v0/documents/{i}_pg.jsonl.gz", 1,
                   "Public Domain (dataset card)", PER_DOC, 30 * MB)
        for i in ("00000", "00005", "00010", "00015")
    ]


def _stack_edu() -> list[RemoteFile]:
    lic = "repository licenses on the Blue Oak Council list (dataset card)"
    return [
        # Each Stack-Edu file holds one programming language (sample check): 0000 is Markdown, 0080 is Python.
        RemoteFile("stackv2_edu_markdown", "common-pile/stackv2_edu_filtered", "stack-edu-0000.json.gz", 1, lic, PER_DOC, 75 * MB),
        RemoteFile("stackv2_edu_python", "common-pile/stackv2_edu_filtered", "stack-edu-0080.json.gz", 1, lic, PER_DOC, 75 * MB),
    ]


def _peps() -> list[RemoteFile]:
    return [RemoteFile("python_enhancement_proposals", "common-pile/python_enhancement_proposals", "raw/documents/00000_peps.jsonl.gz", 1,
                       "Public Domain (dataset card)", PER_DOC)]


def _wikipedia() -> list[RemoteFile]:
    return [
        RemoteFile("wikipedia", "common-pile/wikimedia", f"{i}_wikipedia.com.jsonl.gz", 2,
                   "CC BY-SA (dataset card; documents seen: CC BY-SA 4.0). SHARE-ALIKE", PER_DOC)
        for i in ("00000", "00001")
    ]


def _textbooks() -> list[RemoteFile]:
    lic = "public domain, CC BY, CC BY-SA, CC0 as labelled per document. Partly SHARE-ALIKE"
    return [
        RemoteFile("pressbooks", "common-pile/pressbooks_filtered", "pressbooks-0000.json.gz", 2, lic, PER_DOC),
        RemoteFile("libretexts", "common-pile/libretexts_filtered", "libretexts-0000.json.gz", 2, lic, PER_DOC),
        RemoteFile("oercommons", "common-pile/oercommons_filtered", "oercommons-0000.json.gz", 2, lic, PER_DOC),
    ]


#: Stack Exchange sites chosen for technical troubleshooting (the repository lacks Stack Overflow,
#: Unix and Super User). Every file of each site is fetched; the paths are listed from the repository.
STACKEXCHANGE_SITES = ("askubuntu.com", "dba.stackexchange.com", "devops.stackexchange.com")
STACKEXCHANGE_LICENSE = "CC BY-SA 2.5 / 3.0 / 4.0 (seen in the sample, per document). SHARE-ALIKE"


def fixed_files() -> list[RemoteFile]:
    return [*_gh(), *_irc(), *_gutenberg(), *_stack_edu(), *_peps(), *_wikipedia(), *_textbooks()]


# ---- documentation repositories (shallow, sparse checkouts) -----------------------------------------------


@dataclass(frozen=True)
class DocRepo:
    repo: str
    branch: str
    paths: tuple[str, ...]
    declared_license: str
    license_source: str


DOC_REPOS: tuple[DocRepo, ...] = (
    DocRepo("tldr-pages/tldr", "main", ("pages",), "CC BY 4.0 (scripts MIT)", "LICENSE.md, read 2026-11-12"),
    DocRepo("kubernetes/website", "main", ("content/en/docs",), "CC BY 4.0", "license detected by GitHub (LICENSE)"),
    DocRepo("modelcontextprotocol/modelcontextprotocol", "main", ("docs",),
            "docs CC BY 4.0; specification Apache-2.0, some earlier contributions MIT", "LICENSE, read 2026-11-12"),
    DocRepo("agentclientprotocol/agent-client-protocol", "main", ("docs",), "Apache-2.0", "license detected by GitHub (LICENSE)"),
    DocRepo("sst/opencode", "dev", ("services/site/src/docs/content",), "MIT", "license detected by GitHub (LICENSE)"),
    DocRepo("docker/docs", "main", ("content/manuals", "content/guides"), "Apache-2.0", "license detected by GitHub (LICENSE)"),
    DocRepo("json-schema-org/json-schema-spec", "main", ("specs",), "BSD-style (BSD-3-Clause notice)", "LICENSE, beginning read 2026-11-12"),
)
