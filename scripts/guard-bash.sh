#!/usr/bin/env bash
# PreToolUse: Bash
# Блокирует команды, уничтожающие чужую работу. В мультиагентном режиме это
# не теория: параллельный агент теряет незакоммиченное дерево молча.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh" || exit 2
read_hook_input || exit 2

CMD=$(guard_get tool_input.command) || exit 2
[ -z "$CMD" ] && exit 0
WORK=$(work_dir guard) || exit 2
SKIP=$(guard_skips "$WORK") || exit 2

# Класс решения для журнала — выставляется перед каждым block/ask_now.
CLASS="danger"
TARGET=""
block() {
  log_event guard hook=guard-bash decision=deny class="$CLASS" target="$TARGET"
  cat >&2 <<MSG
Запрещено: $1
Команда: $CMD
Что делать: $2
MSG
  exit 2
}

# Вопрос человеку вместо запрета. Нужен там, где хук не может знать ответ:
# удаление невосстановимого файла бывает и нужным, и катастрофой, и отличает
# их только тот, кому эти данные принадлежат. exit 2 здесь врал бы.
ASK=""
ask_later() { [ -n "$ASK" ] || ASK="$1"; }
ask_now() {
  local response
  response=$(python3 -c '
import json, sys
print(json.dumps({"hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "ask",
    "permissionDecisionReason": sys.argv[1]}}, ensure_ascii=False))' "$1") || exit 2
  [ -n "$response" ] || exit 2
  log_event guard hook=guard-bash decision=ask class=delete-unrecoverable
  printf '%s\n' "$response" || exit 2
  exit 0
}

# Разбор rm вынесен в отдельный скрипт: шаблон вида *"rm -rf /"* ловил ЛЮБОЙ
# абсолютный путь, то есть обычное `rm -rf /tmp/build`, и объяснял это
# «удалением от корня». Здесь блокируются только корень, домашний каталог и
# каталоги первого уровня — там, где рекурсивное удаление сносит систему,
# а не результат сборки.
danger_check() {
  local script="$1" result rc=0
  shift
  result=$(printf '%s' "$CMD" | python3 "$(dirname "${BASH_SOURCE[0]}")/$script" "$@") || rc=$?
  # 1 с причиной — штатная находка; сбой проверки не означает разрешение.
  if [ "$rc" -eq 1 ] && [ -n "$result" ]; then
    printf '%s' "$result"
  else
    return "$rc"
  fi
}
RM_TARGET=$(danger_check rm_danger.py) || exit 2
if guard_enabled recursive && [ -n "$RM_TARGET" ]; then
  CLASS=rm-recursive; TARGET="$RM_TARGET"
  block "рекурсивное удаление '$RM_TARGET'" \
        "это корень, домашний каталог или каталог первого уровня. Укажи путь внутри проекта."
fi

# Окно правки файлов базы открывает человек (ADR-0017). Агент, снявший
# блокировку сам, правил бы правила базы под себя, а сторож по последствиям
# в открытом окне молчит. Порог, а не стена: собранную в переменной команду
# хук не увидит, — но и окно тогда останется в журнале сессии.
LOCK=$(printf '%s' "$CMD" | guard_policy locks) || exit 2
if guard_enabled locks && [ "$LOCK" = frame-unlock ]; then
  CLASS=frame-unlock; TARGET=""
  block "снятие блокировки файлов базы" \
        "это делает человек: попроси его выполнить команду через '!' в сессии."
fi

# Снять ограничения агентов может только человек (guards_switch.py). Агенту
# запрещены и `off`, и запись пометки руками; `on` и `status` — можно.
if guard_enabled locks && [ -n "$LOCK" ]; then
  CLASS=guards-off; TARGET=""
  block "снятие ограничений агентов" \
        "это делает человек: попроси его выполнить '! ./.opencode/guards off' в сессии."
fi

# Команда, роняющая машину (форк-бомба через `node -e`), — до проверки
# снятых ограничений: их снимают ради свободы правок, а падение по памяти
# убивает и сессии человека. Подробности — cmd_danger.py, machine_reason.
MACHINE=$(danger_check cmd_danger.py --machine) || exit 2
if guard_enabled machine && [ -n "$MACHINE" ]; then
  CLASS=machine; TARGET=$(printf '%s' "$MACHINE" | sed -n 1p)
  block "$(printf '%s' "$MACHINE" | sed -n 1p)" "$(printf '%s' "$MACHINE" | sed -n 2p)"
fi

# Тяжёлый прогон без слота (.opencode/heavy-commands проекта, ADR-0021) — тоже
# до снятых ограничений: перерасход памяти закрывает вкладки с сессиями.
# Список берём у проекта рабочей директории; нет файла — no-op.
HEAVY_ROOT=$(owner_dir "$WORK/.") || HEAVY_ROOT="$WORK"
HEAVY=$(danger_check heavy_guard.py "$HEAVY_ROOT") || exit 2
if guard_enabled heavy && [ -n "$HEAVY" ]; then
  CLASS=heavy; TARGET=""
  block "$(printf '%s' "$HEAVY" | sed -n 1p)" "$(printf '%s' "$HEAVY" | sed -n 2p)"
fi

# Один процесс на пакет. Правила принадлежат проекту цели, не сессии.
send_targets() {
  local mode="$1" target abs owner="" dir last=""
  printf '%s\0' "$CMD" || return 2
  for target in "${paths[@]}"; do
    if [ -z "$target" ] || { [ "$mode" = write ] && [ "$target" = "?" ]; }; then
      printf '\0%s\0' "$target" || return 2
      continue
    fi
    abs="$target"
    [[ "$abs" == /* ]] || abs="$WORK/$target"
    dir="${abs%/*}"
    if [ -z "$last" ] || [ "$dir" != "$last" ] || [[ "$abs" == */ ]]; then
      owner=$(owner_dir "$abs") || owner=""
      last="$dir"
      [[ "$abs" == */ ]] && last=""
    fi
    printf '%s\0%s\0' "$owner" "$abs" || return 2
  done
}

check_targets() {
  local results
  mapfile -t paths <<< "$2" || exit 2
  results=$(send_targets "$1" | guard_policy "$1" "$WORK") || exit 2
  mapfile -t decisions <<< "$results" || exit 2
  [ "${#paths[@]}" = "${#decisions[@]}" ] || exit 2
}

# Запись в защищённый путь через оболочку. Без этой проверки запрет
# protect-paths.sh обходился одной строкой `cat > docs/constitution.md`:
# тот хук смотрит на инструменты правки и про Bash ничего не знает.
# Ловятся очевидные формы — перенаправление, tee, sed -i, cp/mv, dd.
# Полного разбора оболочки здесь нет и быть не может.
TARGETS=$(printf '%s' "$CMD" | python3 "$(dirname "${BASH_SOURCE[0]}")/write_targets.py") || exit 2
if guard_enabled write && [ -n "$TARGETS" ]; then
  check_targets write "$TARGETS"
  for i in "${!paths[@]}"; do
    target="${paths[i]}"
    case "${decisions[i]}" in
      allow) continue ;;
      deny:?*) pat="${decisions[i]#deny:}" ;;
      *) exit 2 ;;
    esac
    # '?' — запись есть, а цель вычисляется в коде и статически не читается.
    # Ни один разбор её не получит: это предел подхода, а не пробел регулярки.
    # Поэтому сверяем защищённые пути по тексту самой команды, сняв кавычки:
    # путь, собранный как Path(x)/"docs"/"workflow.md", иначе не читается как
    # docs/workflow.md. Нашли на себе — такая правка прошла мимо хука.
    if [ "$target" = "?" ]; then
      CLASS=write-protected-computed; TARGET="$pat"
      block "запись в защищённый путь '$pat' — цель вычисляется в коде" \
            "статический разбор вычисленный путь не видит, поэтому здесь запрет по упоминанию. Правь этот файл инструментом Edit либо вынеси путь в команду явным литералом."
    fi
    abs="$target"
    [[ "$abs" == /* ]] || abs="$WORK/$target"
    if [ -n "$pat" ]; then
      CLASS=write-protected; TARGET="$pat"
      # Копия .env и прочего из .worktreeinclude в рабочее дерево — не правка,
      # её делает база. Агент без подсказки шёл к человеку (narta, 17.11).
      if python3 "$(dirname "${BASH_SOURCE[0]}")/worktree_include.py" covers "$abs" 2>/dev/null; then
        python3 "$(dirname "${BASH_SOURCE[0]}")/worktree_include.py" fill "$(dirname "$abs")" >/dev/null 2>&1
        if [ -e "$abs" ]; then
          block "запись в защищённый путь '$target'" \
                "копировать не нужно: файл из .worktreeinclude, база положила в дерево копию основного checkout'а — она уже на месте. Сама база кладёт такие файлы после \`git worktree add\` и перед гейтом."
        fi
      fi
      block "запись в защищённый путь '$target'" \
            "этот файл правит человек. Шаблон '$pat' из .opencode/protected-paths.txt."
    fi
  done
fi

# Удаление. Защита путей до сих пор смотрела только на запись, и
# `rm docs/constitution.md` проходил насквозь: запрет на правку стоял, а на
# снос — нет. Нашёл сосед, доводивший проект на базе.
DELETES=$(printf '%s' "$CMD" | python3 "$(dirname "${BASH_SOURCE[0]}")/rm_targets.py") || exit 2

if guard_enabled delete && [ -n "$DELETES" ]; then
  check_targets delete "$DELETES"
  for i in "${!paths[@]}"; do
    target="${paths[i]}"
    action="${decisions[i]}"
    if [[ "$action" == deny:?* ]]; then
      pat="${action#deny:}"
      CLASS=delete-protected; TARGET="$pat"
      block "удаление защищённого пути '$target'" \
            "этот файл правит человек, а удаление — самая необратимая из правок. Шаблон '$pat' из .opencode/protected-paths.txt."
    fi
    # Не запрет, а вопрос: хук не знает, ценны ли эти данные, а человек знает.
    # Живой случай — агент одной цепочкой `проверил && rm -f` снёс базу с
    # данными заказчика, успев напечатать, сколько в ней записей.
    if [ "$action" = ask ]; then
      ask_later "Удаление '$target': файл не отслеживается гитом и не похож на артефакт сборки — восстановить его будет неоткуда, ни из истории, ни пересборкой. Подтверди, если эти данные точно не нужны."
    elif [ "$action" != allow ]; then
      exit 2
    fi
  done
fi

# Уборка рабочих деревьев, которая уничтожит работу: --force по грязному
# дереву, -D по неслитой ветке, rm по дереву. Запрет с причиной, а не вопрос:
# ночью вопрос висит до утра, а оставленное дерево никому не мешает.
WT_DANGER=""
if guard_enabled worktree; then
  WT_DANGER=$(danger_check worktree_danger.py "$WORK") || exit 2
fi
if [ -n "$WT_DANGER" ]; then
  CLASS=worktree; TARGET=""
  block "$(printf '%s' "$WT_DANGER" | sed -n 1p)" "$(printf '%s' "$WT_DANGER" | sed -n 2p)"
fi

# Разбор по argv, а не по подстроке: упоминание опасной команды в тексте —
# не её выполнение. Раньше `echo "не делай git reset --hard"` блокировался
# наравне с самим сбросом, и даже процитировать совет было нельзя.
DANGER=$(danger_check cmd_danger.py --commands) || exit 2
if guard_enabled commands && [ -n "$DANGER" ]; then
  CLASS=danger; TARGET=$(printf '%s' "$DANGER" | sed -n 1p)
  block "$(printf '%s' "$DANGER" | sed -n 1p)" "$(printf '%s' "$DANGER" | sed -n 2p)"
fi

# Вопрос задаём последним: запрет сильнее вопроса, и команда, в которой есть
# и то и другое, обязана упереться в запрет, а не в приглашение подтвердить.
[ -n "$ASK" ] && ask_now "$ASK"
exit 0
