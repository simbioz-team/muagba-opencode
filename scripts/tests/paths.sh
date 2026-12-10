#!/usr/bin/env bash
# Проверка переноса путей: проектные данные живут в .opencode, не в .claude.
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
fail=0

bad=$(grep -RIn --exclude-dir=.git --exclude-dir=__pycache__ --exclude-dir=tests \
  --include='*.py' --include='*.sh' --include='*.json' --include='*.md' \
  '\.claude/' "$ROOT/scripts" "$ROOT/template" "$ROOT/sync" "$ROOT/skills" \
  "$ROOT/questions" "$ROOT/agents" 2>/dev/null | grep -v '~/.claude' || true)
if [ -n "$bad" ]; then
  echo "FAIL: остались проектные пути .claude/"
  echo "$bad"
  fail=1
fi

[ ! -e "$ROOT/template/CLAUDE.md" ] || { echo "FAIL: template/CLAUDE.md остался"; fail=1; }
[ -e "$ROOT/template/opencode.jsonc" ] || { echo "FAIL: нет template/opencode.jsonc"; fail=1; }
[ -d "$ROOT/sync/files/.opencode" ] || { echo "FAIL: нет sync/files/.opencode"; fail=1; }

if [ "$fail" -eq 0 ]; then
  echo "ok: проектные пути в .opencode"
fi
exit "$fail"
