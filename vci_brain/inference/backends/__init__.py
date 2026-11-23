"""Decision backends. Chosen by name; heavy libraries are imported only by the backend that needs them."""
from __future__ import annotations

from vci_brain.inference.backends.base import Backend, BackendError

BACKENDS = ("vci", "hf-llm", "gliclass", "llama-server", "fake")


def make_backend(name: str, model: str | None, threads: int = 4, **options) -> Backend:
    if name == "vci":
        from vci_brain.inference.backends.vci import VciBackend
        return VciBackend(model, threads, **options)
    if name == "hf-llm":
        from vci_brain.inference.backends.hf_llm import HfLlmBackend
        return HfLlmBackend(model, threads, **options)
    if name == "gliclass":
        from vci_brain.inference.backends.gliclass_backend import GliclassBackend
        return GliclassBackend(model, threads, **options)
    if name == "llama-server":
        from vci_brain.inference.backends.llama_server import LlamaServerBackend
        return LlamaServerBackend(model, threads, **options)
    if name == "fake":
        from vci_brain.inference.backends.fake import FakeBackend
        return FakeBackend(model or "ok", threads)
    raise ValueError(f"unknown backend {name!r}; choose one of {', '.join(BACKENDS)}")


__all__ = ["Backend", "BackendError", "BACKENDS", "make_backend"]
