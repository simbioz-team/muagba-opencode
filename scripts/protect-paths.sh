#!/usr/bin/env bash
# PreToolUse: Edit|Write|NotebookEdit
# Блокирует правку защищённых путей. exit 2 = запрет, агент получает причину.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"
read_hook_input

FILE_PATH=$(jq_get tool_input.file_path)
[ -z "$FILE_PATH" ] && exit 0
FILE_PATH="${FILE_PATH//\\//}"   # нормализуем разделители Windows

# Список берём у проекта, которому принадлежит файл; если определить не
# вышло — у рабочей директории. Порядок именно такой: правила на файл
# накладывает его проект, а не тот, из которого запущена сессия.
OWNER_PATH=$(python3 -c 'import os, sys; print(os.path.abspath(os.path.join(*sys.argv[1:])))' "$(work_dir)" "$FILE_PATH")
[ -n "$OWNER_PATH" ] || exit 2
WORK=$(owner_dir "$OWNER_PATH") || WORK=$(work_dir)
# Ограничения сняты человеком (guards_switch.py off) — защита путей молчит.
guards_off "$WORK" && exit 0
PATTERNS=()
while IFS= read -r line; do
  [ -n "$line" ] && PATTERNS+=("$line")
done < <(protected_patterns "$WORK" file)

# Исключения идут первыми: шаблон '.env' ловит по подстроке и '.env.example' —
# файл-образец, который этап Э5 прямо поручает заполнить. Без отрицания
# точечно это не разрулить, формат подстроки слишком груб.
for p in "${PATTERNS[@]}"; do
  case "$p" in
    !*) if mentions "$OWNER_PATH" "${p#!}"; then exit 0; fi ;;
  esac
done

for p in "${PATTERNS[@]}"; do
  case "$p" in !*) continue ;; esac
  WRITE_ONCE=0
  case "$p" in
    +*) WRITE_ONCE=1; p="${p#+}" ;;
  esac
  [ -z "$p" ] && continue
  # Не просто подстрока: шаблон обязан стоять на границе, иначе `.env`
  # накрывает `.environment/` и `os.environ`. См. mentions в _common.sh.
  mentions "$OWNER_PATH" "$p" || continue

  if [ "$WRITE_ONCE" -eq 1 ]; then
    # Файла ещё нет — это создание, оно разрешено.
    [ -e "$OWNER_PATH" ] || [ -L "$OWNER_PATH" ] || continue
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
done
exit 0
