#!/usr/bin/env bash
# Проверка переноса путей: проектные данные живут в .opencode, не в .claude.
set -uo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
fail=0

bad=$(grep -RIn --exclude-dir=.git --exclude-dir=__pycache__ --exclude-dir=tests \
  --include='*.py' --include='*.sh' --include='*.json' --include='*.md' \
  '\.claude/' "$ROOT/scripts" "$ROOT/template" "$ROOT/sync" "$ROOT/skills" \
  "$ROOT/questions" "$ROOT/agents" 2>/dev/null \
  | grep -v '~/.claude' \
  | grep -v '\.claude/worktrees/\*' \
  | grep -vE '/scripts/runtime_paths\.py:[0-9]+: +return \(root / "\.opencode/logs", root / "\.claude/logs"\)$' || true)
# Исключение — именованная группа legacy в правилах имён веток: шаблон
# `.claude/worktrees/*` описывает старый каталог деревьев, которые уборщик
# обязан узнавать на перенесённых проектах. Это не проектный путь базы, а
# имя группы правил; без него брошенные деревья старых проектов не убрать.
# Второе точное исключение — реестр исторических журналов: резолвер обязан
# узнавать существующие журналы обоих типов, но не заводит новые .claude/.
if [ -n "$bad" ]; then
  echo "FAIL: остались проектные пути .claude/"
  echo "$bad"
  fail=1
fi

[ ! -e "$ROOT/template/CLAUDE.md" ] || { echo "FAIL: template/CLAUDE.md остался"; fail=1; }
[ -e "$ROOT/template/opencode.jsonc" ] || { echo "FAIL: нет template/opencode.jsonc"; fail=1; }
[ -d "$ROOT/sync/files/.opencode" ] || { echo "FAIL: нет sync/files/.opencode"; fail=1; }

# Операционные скрипты держат CLAUDE_PROJECT_DIR только как совместимость со
# старым окружением; каркас и скилы обязаны знать одно имя — MUAGBA_PROJECT_DIR.
bad2=$(grep -RIn --exclude-dir=__pycache__ \
  --include='*.py' --include='*.sh' --include='*.json' --include='*.md' \
  'CLAUDE_PROJECT_DIR' "$ROOT/template" "$ROOT/sync" "$ROOT/skills" \
  "$ROOT/questions" "$ROOT/agents" 2>/dev/null || true)
if [ -n "$bad2" ]; then
  echo "FAIL: каркас или скил ссылается на CLAUDE_PROJECT_DIR вместо MUAGBA_PROJECT_DIR"
  echo "$bad2"
  fail=1
fi

if [ "$fail" -eq 0 ]; then
  echo "ok: проектные пути в .opencode"
fi
exit "$fail"
