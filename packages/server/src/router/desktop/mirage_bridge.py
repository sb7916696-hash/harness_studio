"""
Mirage eyes: a small, local vision model that reads what pixels show.

This process is started by the harness (router/desktop/vlm-eyes.ts) and speaks one
JSON object per line on stdin/stdout. The model (Cactus-Compute/mirage, ~22 MB at
2-bit) is loaded on the first request and stays resident, so later frames skip the
load. Nothing is sent anywhere: the engine and weights are files on this machine.

Requests:
  {"id": 1, "op": "describe", "image": "C:\\...\\shot.png", "sections": ["text", "objects"]}
  {"id": 2, "op": "extract", "image": "...", "fields": {"title": {"type": "string"}}}
  {"id": 3, "op": "ping"}
  {"id": 4, "op": "quit"}

Responses:
  {"id": 1, "ok": true, "result": {...}, "ms": 6543}
  {"id": 1, "ok": false, "code": "VLM_ERROR", "error": "..."}
  {"ready": true, "python": "...", "version": "..."}   (written once at start)
"""
import json
import os
import platform
import sys
import time

os.environ.setdefault("CACTUS_TELEMETRY", "0")
os.environ.setdefault("DO_NOT_TRACK", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

_model = None


def send(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def load_model():
    global _model
    if _model is None:
        import cactus  # imported here so "ping" works even before the engine is ready
        from cactus.agent import runtime as _rt

        try:
            threads = int(os.environ.get("CACTUS_THREADS", "0"))
            if threads > 0:
                _rt.set_threads(threads)
        except Exception:
            pass
        _model = cactus.Mirage()
    return _model


def describe(req):
    model = load_model()
    sections = req.get("sections") or ["text", "objects"]
    kwargs = {"sections": sections}
    if req.get("language"):
        kwargs["language"] = req["language"]
    if req.get("keywords"):
        kwargs["keywords"] = req["keywords"]
    raw = model.describe(req["image"], **kwargs)
    out = {}
    if isinstance(raw, dict):
        text = raw.get("text") or []
        out["text"] = [
            {
                "string": item.get("string", ""),
                "bbox": item.get("bbox"),
                "score": item.get("score"),
            }
            for item in text
            if isinstance(item, dict) and str(item.get("string", "")).strip() != ""
        ]
        objects = raw.get("objects") or []
        out["objects"] = [
            {
                "name": item.get("name", ""),
                "bbox": item.get("bbox"),
                "score": item.get("score"),
                "position": item.get("position"),
            }
            for item in objects
            if isinstance(item, dict)
        ]
        if "scene" in raw:
            out["scene"] = raw["scene"]
        out["raw_keys"] = sorted(raw.keys())
    else:
        out["text"] = []
        out["objects"] = []
    return out


def extract(req):
    model = load_model()
    return model.extract(req["image"], req.get("fields") or {})


def handle(req):
    op = req.get("op")
    if op == "ping":
        return {"pong": True, "python": sys.version.split()[0], "platform": platform.platform()}
    if op == "describe":
        return describe(req)
    if op == "extract":
        return extract(req)
    if op == "quit":
        return {"bye": True}
    raise ValueError("unknown op " + str(op))


def main():
    version = None
    try:
        import cactus as _cactus

        version = getattr(_cactus, "__version__", None)
    except Exception as exc:  # the engine is optional until the first request
        version = "unavailable: " + str(exc)[:200]
    send({"ready": True, "python": sys.version.split()[0], "version": version})
    for line in sys.stdin:
        line = line.strip()
        if line == "":
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            started = time.time()
            result = handle(req)
            send({"id": req_id, "ok": True, "result": result, "ms": int((time.time() - started) * 1000)})
            if isinstance(result, dict) and result.get("bye"):
                break
        except Exception as exc:
            send({"id": req_id, "ok": False, "code": "VLM_ERROR", "error": str(exc)[:500]})


if __name__ == "__main__":
    main()
