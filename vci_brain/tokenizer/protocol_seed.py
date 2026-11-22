"""
A deterministic seed text in the shape of the structured control format, built from REAL identifiers:
the 113 agent ids, names and binaries in cli-catalog.json, and the state, transport and decision names the
router already uses. It makes sure those identifiers and the JSON field names are well represented in the
tokenizer's vocabulary.

PROVISIONAL (tokenizer v0): the JSON schemas of the control format are not final until the scenario
generator exists. No model has been trained on this tokenizer yet, so versioning it to v1 later costs nothing;
after a model is trained on a tokenizer, changing it means retraining.

This file contains no user data: only catalog names and fixed vocabulary.
"""
from __future__ import annotations

import json
import random
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "packages" / "server" / "src" / "cli-catalog.json"

#: Names the router already uses (packages/server/src/router/connect.ts, availability.ts, shared/extensions.ts).
CONNECTION_STATES = ["connected", "testing", "quota exhausted", "rate limited", "busy", "not signed in", "uses an API key", "no way found", "interactive only"]
TRANSPORTS = ["CLI-ACP", "LOCAL-HTTP", "CLI-HEADLESS", "MCP-SERVER", "PTY", "MCP-WORKER", "API-KEY", "INTERACTIVE-ONLY"]
AVAILABILITY = ["BUSY", "RATE_LIMITED", "QUOTA_EXHAUSTED", "BILLING_REQUIRED", "AUTH", "CAPABILITY_MISMATCH", "CONTEXT_LIMIT"]
DECISIONS = ["EXECUTE", "SPLIT", "DEFER", "REROUTE", "REFUSE", "NEEDS_INFORMATION"]
INTENTS = ["feature_development", "bug_fix", "refactor", "code_explanation", "repository_analysis", "testing", "documentation", "security_review", "devops", "database", "conversation"]
LEVELS = ["easy", "medium", "hard"]
METHODS = ["ACP", "HTTP", "HEADLESS", "MCP", "PTY"]
REASONS = [
    "The supplied capability report meets the task requirements.",
    "The application is not signed in; the user must sign in first.",
    "The daily allowance is used up and resets later.",
    "No connection method in the report supports this task.",
    "The request is outside what the harness can do.",
    "The task is large; splitting it into smaller steps is safer.",
]


def _agents() -> list[dict]:
    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    return data["agents"] if isinstance(data, dict) else data


def build_seed(documents: int = 4000, seed: int = 20261112) -> list[str]:
    """Returns `documents` structured snippets: candidate reports, decisions and error records."""
    rng = random.Random(seed)
    agents = _agents()
    out: list[str] = []
    for n in range(documents):
        picks = rng.sample(agents, rng.randint(2, 5))
        candidates = [
            {
                "application": a["id"],
                "name": a["name"],
                "binary": a.get("binary"),
                "state": rng.choice(CONNECTION_STATES),
                "transport": rng.choice(TRANSPORTS),
                "quota_known": rng.choice([True, False]),
                "tokens_used_today": rng.randrange(0, 2_000_000),
            }
            for a in picks
        ]
        chosen = rng.choice(picks)
        kind = n % 4
        if kind == 0:
            body = {"task_id": f"TASK-{n:04d}", "intent": rng.choice(INTENTS), "level": rng.choice(LEVELS), "candidates": candidates}
        elif kind == 1:
            body = {
                "task_id": f"TASK-{n:04d}", "intent": rng.choice(INTENTS), "decision": rng.choice(DECISIONS),
                "application_ranking": [{"application": c["application"], "connection_method": rng.choice(METHODS), "capability_match": rng.choice([True, False])} for c in candidates],
                "confidence": round(rng.random(), 2), "reason": rng.choice(REASONS),
            }
        elif kind == 2:
            body = {"task_id": f"TASK-{n:04d}", "error_classification": rng.choice(AVAILABILITY), "application": chosen["id"], "retry_after_seconds": rng.randrange(0, 86_400), "recovery": rng.choice(["wait", "sign_in", "reroute", "ask_user"])}
        else:
            body = {"task_id": f"TASK-{n:04d}", "decision": "REFUSE", "refusal": {"code": rng.choice(["unsupported_application", "missing_capability", "off_scope", "needs_information"]), "application": chosen["id"]}, "reason": rng.choice(REASONS)}
        out.append(json.dumps(body, indent=rng.choice([None, 2])))
    return out
