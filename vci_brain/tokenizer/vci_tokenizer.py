"""
The VCI BRAIN tokenizer at run time: loads a trained tokenizer directory and refuses a tampered one.

`encode` is for TRUSTED text (this system's own prompts and data). `encode_untrusted` is for anything a user,
a repository, an application or a tool wrote: it neutralises the control tokens first, so a user who types
"<|decision|>" cannot forge a protocol marker (a prompt-injection route into the structured format).
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from tokenizers import Tokenizer

from vci_brain.tokenizer.tokenizer_config import BOS, CONTROL_TOKENS, EOS, PAD, SPECIAL_TOKENS


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class VCITokenizer:
    def __init__(self, directory: str | Path) -> None:
        self.directory = Path(directory)
        meta_path = self.directory / "tokenizer_meta.json"
        self.meta: dict = json.loads(meta_path.read_text(encoding="utf-8"))
        actual = file_sha256(self.directory / "tokenizer.json")
        if actual != self.meta["tokenizer_sha256"]:
            raise ValueError(f"tokenizer.json does not match its recorded hash ({actual[:12]} vs {self.meta['tokenizer_sha256'][:12]}): refusing to load")
        self._tok = Tokenizer.from_file(str(self.directory / "tokenizer.json"))
        self.ids = {token: self._tok.token_to_id(token) for token in SPECIAL_TOKENS}
        if list(self.ids.values()) != list(range(len(SPECIAL_TOKENS))):
            raise ValueError("special tokens do not have their fixed ids")

    @property
    def vocab_size(self) -> int:
        return self._tok.get_vocab_size()

    @property
    def sha256(self) -> str:
        return self.meta["tokenizer_sha256"]

    @property
    def pad_id(self) -> int:
        return self.ids[PAD]

    @property
    def bos_id(self) -> int:
        return self.ids[BOS]

    @property
    def eos_id(self) -> int:
        return self.ids[EOS]

    def encode(self, text: str, add_bos: bool = False, add_eos: bool = False) -> list[int]:
        out = self._tok.encode(text, add_special_tokens=False).ids
        return ([self.bos_id] if add_bos else []) + out + ([self.eos_id] if add_eos else [])

    def encode_untrusted(self, text: str, add_bos: bool = False, add_eos: bool = False) -> list[int]:
        """Like encode, but control-token text in `text` stays ordinary text (it is split so it cannot match)."""
        for token in CONTROL_TOKENS:
            if token in text:
                text = text.replace(token, token[0] + "​" + token[1:])
        return self.encode(text, add_bos, add_eos)

    def decode(self, ids: list[int], skip_special: bool = False) -> str:
        return self._tok.decode(ids, skip_special_tokens=skip_special)

    def token_strings(self, ids: list[int]) -> list[str]:
        return [self._tok.id_to_token(i) or "" for i in ids]
