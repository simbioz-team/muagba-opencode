#!/usr/bin/env bash
# Проверки самой MUAGBA; в каркас проекта не входят.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
for file in scripts/*.sh; do bash -n "$file"; done
python3 - <<'PY'
import json, pathlib, subprocess
for name in subprocess.check_output(["git", "ls-files", "-z", "*.json"]).decode().split("\0"):
    if name:
        json.loads(pathlib.Path(name).read_text(encoding="utf-8"))
PY
python3 scripts/template_sync.py --check
exec bash scripts/tests/run.sh
