#!/usr/bin/env bash
# PreToolUse: Edit|Write|NotebookEdit
# Блокирует правку защищённых путей. exit 2 = запрет, агент получает причину.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh" || exit 2
read_hook_input || exit 2

FILE_PATH=$(guard_get tool_input.file_path) || exit 2
[ -z "$FILE_PATH" ] && exit 0
FILE_PATH="${FILE_PATH//\\//}"   # нормализуем разделители Windows

# Список берём у проекта, которому принадлежит файл; если определить не
# вышло — у рабочей директории. Порядок именно такой: правила на файл
# накладывает его проект, а не тот, из которого запущена сессия.
WORK=$(work_dir guard) || exit 2
PATHS=$(python3 -c 'import os, sys, pathlib
raw = os.path.join(*sys.argv[1:])
for path in dict.fromkeys((os.path.abspath(raw), str(pathlib.Path(raw).resolve()))):
    if "\n" in path or "\r" in path: sys.exit(2)
    print(path)' "$WORK" "$FILE_PATH") || exit 2
[ -n "$PATHS" ] || exit 2
# Сохраняем ограничения как имени ссылки, так и её фактической цели.
SESSION_WORK=$WORK
p=
while IFS= read -r OWNER_PATH; do
  OWNER=$(guard_policy owner "$(dirname -- "$OWNER_PATH")") || exit 2
  WORK=${OWNER:-$SESSION_WORK}
  SKIP=$(guard_skips "$WORK") || exit 2
  guard_enabled file || continue
  p=$(printf '%s' "$OWNER_PATH" | guard_policy file "$WORK") || exit 2
  [ -z "$p" ] || break
done <<< "$PATHS"
if [ -n "$p" ]; then
  if [[ "$p" == +* ]]; then
    p="${p#+}"
    log_event_at "$WORK" guard hook=protect-paths decision=deny class=write-once target="+$p"
    cat >&2 <<MSG
Запрещено: $FILE_PATH попадает под шаблон '$p' — записывается один раз.
Что делать: этот файл менять нельзя, его правят только руками человека.
Если содержимое устарело — принеси новую версию отдельным файлом, а старую
пометь как устаревшую. Исправления по существу идут в документы проекта.
MSG
    exit 2
  fi

  log_event_at "$WORK" guard hook=protect-paths decision=deny class=write-protected target="$p"
  cat >&2 <<MSG
Запрещено: $FILE_PATH попадает под защищённый шаблон '$p'.
Что делать: правка этого файла — работа человека. Попроси внести её самому
либо снять шаблон из .opencode/protected-paths.txt, если запрет уже не нужен.
MSG
  exit 2
fi
exit 0
