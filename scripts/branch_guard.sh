#!/usr/bin/env bash
# PreToolUse: Bash — имя новой ветки по правилам проекта.
#
# Правила имён — один машинный источник, `.opencode/branch-rules.json`.
# Проект, который файла не завёл, хука не видит: база ставится на любой
# проект без подготовки, и схему веток выбирает проект, а не плагин.
#
# Ловятся только команды, которые СОЗДАЮТ ветку:
#   git switch -c NAME / --create NAME
#   git checkout -b NAME / -B NAME
#   git branch NAME            (без флагов: `git branch -a`, `-d old` — не создание)
#   git worktree add -b NAME PATH
# Составная команда разбирается общим лексером shell_split.py: `echo "git
# switch -c x"` не блокируется, а `git status && git checkout -b x` — да.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/_common.sh"
read_hook_input

CMD=$(jq_get tool_input.command)
[ -z "$CMD" ] && exit 0

WORK=$(work_dir)
RULES="$WORK/.opencode/branch-rules.json"
# Нет файла — нет правила. Про то, что проект не завёл правила, скажет проба
# git.branch-rules в setup_state, а не запрет посреди работы.
[ -f "$RULES" ] || exit 0
guards_off "$WORK" && exit 0

FOUND=$(printf '%s' "$CMD" | python3 "$HERE/branch_rules.py" created-branches 2>/dev/null)
[ -z "$FOUND" ] && exit 0

while IFS= read -r name; do
  [ -n "$name" ] || continue
  OUT=$(python3 "$HERE/branch_rules.py" --cwd "$WORK" check-branch "$name" 2>&1)
  code=$?
  [ "$code" -eq 0 ] && continue
  # 2 — имя не по шаблону либо правила битые (тогда OUT говорит, что именно).
  # 1 — файла правил нет; сюда не доходит, потому что выше проверено его наличие.
  [ "$code" -eq 2 ] || exit 0
  log_event guard hook=branch-guard decision=deny class=branch-name
  cat >&2 <<MSG
Запрещено: создание ветки с именем вне правил проекта.
Ветка: $name
$OUT
Команда: $CMD
Что делать: назови ветку по шаблону выше. Правила — $RULES.
MSG
  exit 2
done <<< "$FOUND"
exit 0
