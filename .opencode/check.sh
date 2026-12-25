#!/usr/bin/env bash
# Проверки самой MUAGBA; в каркас проекта не входят.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [ "${1:-}" = --event ] || [ "${1:-}" = --level ]; then
    exec .venv/bin/python -m src.checks.workflow "$@"
fi
if [ -n "${MUAGBA_GATE_EVENT:-}" ] && [ -x .venv/bin/python ]; then
    changed=()
    if [ -f "${MUAGBA_GATE_CHANGED:-}" ]; then
        changed=(--changed "$MUAGBA_GATE_CHANGED")
    elif base=$(git merge-base HEAD origin/develop 2>/dev/null); then
        changed=(--base "$base")
    fi
    exec .venv/bin/python -m src.checks.workflow --event agent_turn_completed "${changed[@]}"
fi
for file in scripts/*.sh; do bash -n "$file"; done
python3 - <<'PY'
import json, pathlib, subprocess
for name in subprocess.check_output(["git", "ls-files", "-z", "*.json"]).decode().split("\0"):
    if name:
        json.loads(pathlib.Path(name).read_text(encoding="utf-8"))
PY
python3 scripts/template_sync.py --check
exec bash scripts/tests/run.sh
