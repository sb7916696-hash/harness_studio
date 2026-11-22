#!/usr/bin/env bash
# Calls the OpenClaw Gateway's decision_evaluate (routing facts) the way the harness does. Needs the Gateway on 127.0.0.1:18890.
# Usage: bash scripts/gateway_decision_check.sh ["request text"]
set -u
TOKEN_FILE="C:/REA-ClaudeCode/harness-studio/.openclaw-harness-state/.gateway-token"
TOKEN="$(cat "$TOKEN_FILE")"
TEXT="${1:-Fix the failing login test in the auth module and explain the cause.}"
BODY=$(python - "$TEXT" <<'PY'
import json, sys
c = lambda *v: {k: k for k in v}
print(json.dumps({"tool": "decision_evaluate", "agentId": "brain", "args": {"state": sys.argv[1], "questions": {
    "intent": {"type": "choice", "criteria": c("conversation","code_explanation","code_generation","bug_fix","refactor","repository_analysis","feature_development","testing","documentation","security_review","devops","database","off_scope","unsafe_request","permission_bypass","unclear")},
    "level": {"type": "choice", "criteria": c("easy","medium","hard","none")},
    "time": {"type": "choice", "criteria": c("short","medium","long","none")},
    "unclear": {"type": "choice", "criteria": c("ambiguous_request","conflicting_instructions","clear")},
    "application": {"type": "choice", "criteria": c("claude-code","codex","none")}}}}))
PY
)
curl -sS -m 300 -w "\nHTTP %{http_code}\n" http://127.0.0.1:18890/tools/invoke -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "$BODY"
