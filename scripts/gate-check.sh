#!/usr/bin/env bash
# Stop и SubagentStop: гейт завершения хода.
# Запускает .opencode/check.sh проекта. Нет файла — гейта нет, exit 0.
# Claude Code перебивает Stop-хук после 8 подряд блокировок, так что
# вечного цикла не будет.
#
# На сабагенте — только у того, кто сдаёт код. Раньше SubagentStop гейта не
# имел вовсе: implementer гонял проверку лишь потому, что так написано в его
# промпте, то есть по просьбе, а не по механике. У проверяющего и
# исследователя проверять нечего — они не правят код. Исполнитель базы
# держится по имени; роль проекта — по свойству (gate_scope.py): в её
# дереве есть то, чего нет в дереве сессии. По одному имени narta-вская
# implementer-high сдавала задачи без гейта с этапа 1.4.
#
# Остановка ради вопроса гейтом не держится. Гейт существует, чтобы агент
# не доложил «готово» при красной проверке. Агент, сделавший полдела и
# спрашивающий человека, «готово» не докладывает — а держать его значит
# заставить чинить вместо того, чтобы спросить. Красноту при этом не
# прячем: человек получает предупреждение. Нашёл проект narta на Э5–Э7.
#
# Уже проверенное зелёным заново не проверяется. У координатора ход
# кончается постоянно — отдал задачу и ждёт, прочитал, ответил человеку, —
# и гейт гонял полный check.sh впустую: у narta за этап 1.4 это 131 прогон,
# 651 минута, 130 зелёных. Отпечаток — хеш дерева рабочих файлов
# (gate_key.py), а не HEAD: коммит без правок — не новое дерево. Зелёные
# деревья пишутся в общий список всех рабочих деревьев репозитория
# ($(git rev-parse --git-common-dir)/muagba-gate-green): ff-слияние в дерево
# координатора приносит дерево, уже проверенное гейтом исполнителя. У narta
# на спеке 022 эти два случая — 43 лишних прогона, ~3 ч. Изменения вне git
# (база, окружение, файлы из .gitignore) отпечаток не видит.
# MUAGBA_GATE_ALWAYS=1 — проверять всегда.
#
# Проверка знает, кто её вызвал: MUAGBA_GATE_EVENT=Stop|SubagentStop. Проект
# может в ходе координатора гонять только быстрое (см. каркас check.sh).
# Поэтому сдаче исполнителя засчитывается только зелёное SubagentStop, а
# ходу координатора — любое: каркас исходит из того, что часть Stop не шире
# части SubagentStop.
#
# Что изменилось с последнего зелёного дерева этого рабочего дерева, гейт
# передаёт проверке: MUAGBA_GATE_BASE — то дерево, MUAGBA_GATE_CHANGED —
# файл со списком путей, по строке. Дорогие условные шаги (замеры вёрстки
# у narta) проект решает по нему, а не по всей ветке: ветка фичи трогает
# всё, и у narta замеры шли на каждом прогоне — 4 мин из 5. База — то из
# проверенных деревьев (последнее зелёное, зелёный предок HEAD, общий
# предок с веткой, проверенной вне гейта), от которого изменилось меньше
# всего. Проверенного нет — переменных нет, проект решает как прежде.
#
# Красное неизменное дерево не гоняется снова: тот же отпечаток и то же
# событие в пределах MUAGBA_GATE_RED_TTL (600 с) — прошлый итог без
# прогона, decision=cached_red; вопрос отпускается, как при прогоне.
#
# Остановка «жду свой фоновый прогон» — не сдача: агент проснётся по
# уведомлению и остановится снова. Такие остановки гейт не держит и
# ничего не гоняет (decision=deferred), если во входе хука есть живые
# фоновые shell-задачи самого агента (gate_key.py waiting): фоновый
# сабагент не в счёт. У narta на спеке 022 это 22 прогона, ~1,5 ч нагрузки
# рядом с его же тестами. Задача старше MUAGBA_GATE_DEFER_MAX_S (по
# умолчанию — отсечка гейта) — не прогон, а dev-сервер или сторож: по ней
# не откладывается. Предел: такая задача моложе отсечки на последней
# остановке исполнителя — сдача без гейта; дерево исполнителя тогда не в
# списке зелёных, и его проверит Stop координатора после слияния.
# MUAGBA_GATE_ALWAYS=1 отключает отсрочку.
#
# MUAGBA_GATE_STOP=commit — ход координатора (Stop) проверяется, только
# когда сдвинулся HEAD: коммит, ff-слияние исполнителя, rebase. Правки без
# коммита между ходами — середина работы, decision=skipped_midtask, в
# список зелёных не пишется. Сигнал — по состоянию репозитория, а не по
# дисциплине агента и не по формату доски: закрытие задачи всегда коммит
# (код и отметка доски — одним коммитом, правило базы), а отметка
# «[x]» в tasks.md пропускает доску вне репозитория и откат отметки.
# Однажды проверенный HEAD не гоняется снова, пока не сдвинется, — кроме
# красного: тогда каждый ход, пока не позеленеет, но неизменное красное
# дерево отвечает прошлым итогом без прогона (ниже, MUAGBA_GATE_RED_TTL). Предел: незакоммиченное
# на остановке гейт не видит, и прерванный прогон не повторяется до
# следующего коммита — их ловят SubagentStop, pre-push и CI. SubagentStop
# режим не меняет. У narta 26.10 человек правил код по шагам, и каждый ход
# гонял быструю часть по ~500 с.
#
# Каждый прогон — в журнал с длительностью: decision=pass|block|timeout|
# released_on_question и duration_ms; пропуски — cached, cached_red,
# deferred и skipped_midtask.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"
read_hook_input

EVENT=$(jq_get hook_event_name)
# Каждое закрытие хода основной сессии — в журнал: без этого нечем
# откалибровать границу ходов в условии /goal. SubagentStop пишет log-agent.sh.
[ "$EVENT" = "Stop" ] && log_event turn
if [ "$EVENT" = "SubagentStop" ]; then
  case "$(jq_get agent_type)" in
    implementer|*:implementer|implementer-deep|*:implementer-deep|implementer-light|*:implementer-light) ;;
    # Служебные вызовы Claude Code — без роли, кода не сдают.
    '') exit 0 ;;
    # Роль проекта: держим, если она сдаёт код — см. gate_scope.py.
    *) python3 "$(dirname "${BASH_SOURCE[0]}")/gate_scope.py" "$(jq_get cwd)" \
         "$(jq_get transcript_path)" "$(project_dir)" || exit 0 ;;
  esac
fi

# Важно: берём cwd из входа, а не CLAUDE_PROJECT_DIR. В worktree-сессии
# агент работает в своём дереве, и проверять надо именно его.
WORK=$(work_dir)
CHECK="$WORK/.opencode/check.sh"
# Ограничения сняты человеком (guards_switch.py off) — гейта нет.
if guards_off "$WORK"; then log_event gate decision=guards_off; exit 0; fi
[ -x "$CHECK" ] || exit 0

# Дерево, заведённое `git worktree add` мимо Claude Code, стартует без файлов
# из .worktreeinclude (.env), и проверка падает на окружении, а не на коде:
# у narta 17.11 — ~12 красных ходов подряд. Докладываем недостающее копией
# основного checkout'а; своё дерева не трогается. Нет .worktreeinclude — no-op.
PLACED=$(python3 "$(dirname "${BASH_SOURCE[0]}")/worktree_include.py" fill "$WORK" 2>/dev/null | tr '\n' ' ')
[ -n "$PLACED" ] && log_event gate worktree_include="${PLACED% }"

KEYPY="$(dirname "${BASH_SOURCE[0]}")/gate_key.py"
if [ -z "${MUAGBA_GATE_ALWAYS:-}" ]; then
  WAIT=$(printf '%s' "$HOOK_INPUT" | python3 "$KEYPY" waiting "${MUAGBA_GATE_DEFER_MAX_S:-${MUAGBA_GATE_TIMEOUT:-1500}}" 2>/dev/null)
  if [ -n "$WAIT" ]; then
    log_event gate decision=deferred background="$WAIT"
    exit 0
  fi
fi

# Список зелёных — в общем каталоге git всех рабочих деревьев; последнее
# зелёное этого дерева — в его собственном каталоге git. Оба вне рабочего
# дерева: иначе они сами меняли бы отпечаток.
gitpath() {  # <аргументы rev-parse> → абсолютный путь или пусто
  local p
  p=$(git -C "$WORK" rev-parse "$@" 2>/dev/null) || return 0
  case "$p" in ''|/*) printf '%s' "$p" ;; *) printf '%s' "$WORK/$p" ;; esac
}
LEDGER=$(gitpath --git-common-dir); [ -n "$LEDGER" ] && LEDGER="$LEDGER/muagba-gate-green"
LAST=$(gitpath --git-path muagba-gate-last)
# Чьё зелёное засчитывается этому событию.
case "$EVENT" in
  SubagentStop) ACCEPT="SubagentStop" ;;
  *) ACCEPT="$EVENT SubagentStop" ;;
esac
green_has() {  # <дерево> → 0, если оно зелёное для этого события
  [ -f "$LEDGER" ] || return 1
  local e
  for e in $ACCEPT; do grep -qxF -- "$1 $e" <(cut -d' ' -f1,2 "$LEDGER") && return 0; done
  return 1
}
remember() {  # <дерево> <событие> — записать зелёное
  printf '%s %s %s\n' "$1" "$2" "$(date +%s)" >> "$LEDGER" 2>/dev/null
  printf '%s %s\n' "$1" "$2" > "$LAST" 2>/dev/null
  # Список растёт с каждым зелёным: держим последние 1000 строк.
  if [ "$(wc -l < "$LEDGER" 2>/dev/null || echo 0)" -gt 2000 ]; then
    tail -n 1000 "$LEDGER" > "$LEDGER.$$" 2>/dev/null && mv -f "$LEDGER.$$" "$LEDGER" 2>/dev/null
  fi
}

# Вопрос — последняя непустая строка ответа кончается «?». Обёртки разметки
# и закрывающие кавычки не мешают.
is_question() {
  printf '%s' "$(jq_get last_assistant_message)" | python3 -c '
import sys
lines = [l.strip() for l in sys.stdin.read().splitlines() if l.strip()]
sys.exit(0 if lines and lines[-1].rstrip("*_`»\")» ").endswith("?") else 1)
'
}
release_question() {  # <код>
  python3 -c '
import json, sys
print(json.dumps({"systemMessage":
    f"Внимание: .opencode/check.sh красный (код {sys.argv[1]}). Агент остановился "
    "ради вопроса, а не доложил готовность — работа не закончена."},
    ensure_ascii=False))' "$1"
}
block_message() {  # <код> <вывод> [<пометка>]
  {
    echo "Гейт не пройден: .opencode/check.sh завершился с кодом $1."
    [ -n "${3:-}" ] && echo "$3"
    echo "Ход не может быть закрыт, пока проверка красная."
    echo "--- последние 50 строк вывода ---"
    printf '%s\n' "$2" | tail -n 50
    echo "--- ---"
    echo "Что делать: исправь причину, а не подавляй симптом. Если проверка"
    echo "падает не из-за твоих правок или без человека дальше не пройти —"
    echo "задай ему вопрос: остановку ради вопроса гейт не держит, а человек"
    echo "увидит, что проверка красная."
  } >&2
}
# Последнее красное этого дерева: «дерево событие время код», строка
# «где упало», хвост вывода. Тот же отпечаток и то же событие — проверка
# дала бы то же самое, и гейт отвечает прошлым итогом без прогона. У narta
# режим commit гонял красный HEAD на каждом ходу: 44 повтора той же
# ошибки, однажды 10 подряд по ~50 с на упавшем сервере Playwright, у
# doc-service — 6 прогонов на ответы в обсуждении спеки. Окружение (база,
# браузер, порт) отпечаток не видит, поэтому прошлое красное живёт
# MUAGBA_GATE_RED_TTL секунд (600): починил окружение — через столько же
# гейт проверит снова. MUAGBA_GATE_ALWAYS=1 — без повтора.
RED=$(gitpath --git-path muagba-gate-red)
save_red() {  # <код> <где упало> <вывод>
  [ -n "$RED" ] && [ -n "$KEY" ] || return 0
  { printf '%s %s %s %s\n%s\n' "$KEY" "$EVENT" "$(date +%s)" "$1" "$2"
    printf '%s\n' "$3" | tail -n 50; } > "$RED" 2>/dev/null
  return 0
}

KEY=""
[ -n "$LEDGER" ] && [ -n "$LAST" ] && [ -z "${MUAGBA_GATE_ALWAYS:-}" ] && KEY=$(python3 "$KEYPY" key "$WORK" 2>/dev/null)
if [ -n "$KEY" ] && green_has "$KEY"; then
  # Последним зелёным этого дерева становится принесённое: следующий
  # прогон сравнивает с ним.
  printf '%s %s\n' "$KEY" "$EVENT" > "$LAST" 2>/dev/null
  log_event gate decision=cached
  exit 0
fi

if [ -n "$KEY" ] && [ -f "$RED" ]; then
  read -r RKEY REVENT RTS RCODE < "$RED"
  RAGE=$(( $(date +%s) - ${RTS:-0} ))
  if [ "$RKEY" = "$KEY" ] && [ "$REVENT" = "$EVENT" ] && [ "$RAGE" -lt "${MUAGBA_GATE_RED_TTL:-600}" ]; then
    RFAILED=$(sed -n 2p "$RED")
    if is_question; then
      release_question "$RCODE"
      log_event gate decision=released_on_question code="$RCODE" failed_at="$RFAILED" cached_red_s="$RAGE"
      exit 0
    fi
    block_message "$RCODE" "$(sed 1,2d "$RED")" \
      "Это итог прогона $RAGE с назад: рабочие файлы с тех пор не менялись, и проверка не запускалась. Починил окружение, а не файлы, — гейт проверит снова через $(( ${MUAGBA_GATE_RED_TTL:-600} - RAGE )) с."
    log_event gate decision=cached_red code="$RCODE" failed_at="$RFAILED" cached_red_s="$RAGE"
    exit 2
  fi
fi

# Ход координатора в режиме commit: проверяется сдвинувшийся HEAD.
STOPHEAD=""
if [ "$EVENT" = "Stop" ] && [ "${MUAGBA_GATE_STOP:-}" = "commit" ] && [ -n "$KEY" ]; then
  STOPHEAD=$(gitpath --git-path muagba-gate-stop-head)
  STOP_TREE=$(python3 "$KEYPY" head "$WORK" 1 2>/dev/null | head -n 1)
  SEEN="" SEEN_RESULT=""
  [ -f "$STOPHEAD" ] && read -r SEEN SEEN_RESULT < "$STOPHEAD"
  if [ -n "$STOP_TREE" ]; then
    if [ "$STOP_TREE" = "$SEEN" ] && [ "$SEEN_RESULT" != "block" ]; then
      log_event gate decision=skipped_midtask head_result="$SEEN_RESULT"
      exit 0
    fi
    if green_has "$STOP_TREE"; then
      # HEAD пришёл уже проверенным (ff исполнителя) — поверх правки без коммита.
      printf '%s pass\n' "$STOP_TREE" > "$STOPHEAD" 2>/dev/null
      log_event gate decision=skipped_midtask head_result=green
      exit 0
    fi
    printf '%s started\n' "$STOP_TREE" > "$STOPHEAD" 2>/dev/null
  fi
fi
stop_result() {  # <итог> — что вышло у HEAD этого хода
  [ -n "$STOPHEAD" ] && [ -n "${STOP_TREE:-}" ] && printf '%s %s\n' "$STOP_TREE" "$1" > "$STOPHEAD" 2>/dev/null
  return 0
}

# База для MUAGBA_GATE_CHANGED — проверенное дерево, от которого
# изменилось меньше всего. Кандидаты, все проверенные для этого события:
# - последнее зелёное этого дерева (объект мог уйти с git gc);
# - ближайшее зелёное по первым родителям HEAD (до MUAGBA_GATE_BASE_DEPTH,
#   20): исполнитель начинает с головы ветки фичи, а она — слитое дерево
#   прошлого исполнителя плюс коммит журнала координатора; у narta на 022
#   без этого первый прогон каждого дерева гонял замеры вёрстки — 22
#   прогона, ~88 мин;
# - общие предки HEAD с ветками, проверенными вне гейта (gate_key.py
#   verified; MUAGBA_GATE_VERIFIED — ветки через пробел, по умолчанию
#   @{upstream} и origin/HEAD; none — не доверять): слияние PR делает
#   хостинг, и в зелёные гейта оно не попадает.
# Меньший список, а не первый найденный: после rebase или слияния develop
# последнее зелёное — дерево до чужого кода, и в «изменённое» уходил весь
# он. У narta 06.11 сессия, писавшая только спеку, получала 155–286 чужих
# путей и замеры вёрстки по 12 минут на ответ. База только сужает список
# путей: прогон по ней не пропускается.
BASE="" CHANGED=""
if [ -n "$KEY" ]; then
  CANDS=()
  if [ -f "$LAST" ]; then
    read -r LTREE LEVENT < "$LAST"
    case " $ACCEPT " in *" ${LEVENT:-} "*) CANDS+=("${LTREE:-}") ;; esac
  fi
  while read -r HTREE; do
    [ -n "$HTREE" ] && green_has "$HTREE" && { CANDS+=("$HTREE"); break; }
  done < <(python3 "$KEYPY" head "$WORK" "${MUAGBA_GATE_BASE_DEPTH:-20}" 2>/dev/null)
  # shellcheck disable=SC2086  # ветки — через пробел
  while read -r VTREE; do
    [ -n "$VTREE" ] && CANDS+=("$VTREE")
  done < <(python3 "$KEYPY" verified "$WORK" ${MUAGBA_GATE_VERIFIED:-} 2>/dev/null)
  BEST_N=""
  for C in ${CANDS[@]+"${CANDS[@]}"}; do
    [ -n "$C" ] && git -C "$WORK" cat-file -e "$C^{tree}" 2>/dev/null || continue
    T=$(mktemp "${TMPDIR:-/tmp}/muagba-gate-changed.XXXXXX") || continue
    if python3 "$KEYPY" changed "$WORK" "$C" "$KEY" > "$T" 2>/dev/null; then
      N=$(wc -l < "$T" | tr -d ' ')
      if [ -z "$BEST_N" ] || [ "$N" -lt "$BEST_N" ]; then
        [ -n "$CHANGED" ] && rm -f "$CHANGED"
        BASE=$C CHANGED=$T BEST_N=$N
        continue
      fi
    fi
    rm -f "$T"
  done
fi
trap '[ -n "$CHANGED" ] && rm -f "$CHANGED"' EXIT

# Подготовка дерева проекта (.opencode/worktree-setup: зависимости, .env) —
# перед прогоном, а не до кэша: зелёное из кэша её не ждёт. Дерево, которое
# Claude Code завёл сам, хук `git worktree add` не видел, и без node_modules
# быстрая часть краснела на tsc (наставник, 26.11). Нет скрипта — no-op.
# Упал — проверка всё равно идёт: красное покажет причину, а сбой
# подготовки пойдёт в сообщение рядом с ней.
SETUP_NOTE=""
SETUP_OUT=$(python3 "$(dirname "${BASH_SOURCE[0]}")/worktree_include.py" setup "$WORK" 2>&1)
SETUP_CODE=$?
if [ "$SETUP_CODE" -ne 0 ]; then
  SETUP_NOTE=".opencode/worktree-setup упал (код $SETUP_CODE), проверка шла без подготовки дерева:
$(printf '%s\n' "$SETUP_OUT" | tail -n 15)"
  log_event gate worktree_setup=failed code="$SETUP_CODE"
fi

# Своя отсечка по времени — python, а не coreutils timeout: его нет на
# macOS. Проверка идёт в своей группе процессов и убивается целиком:
# pytest и браузер e2e иначе переживают check.sh.
START_MS=$(python3 -c 'import time;print(int(time.time()*1000))')
OUTPUT=$(cd "$WORK" && env MUAGBA_GATE_EVENT="$EVENT" \
  ${BASE:+"MUAGBA_GATE_BASE=$BASE" "MUAGBA_GATE_CHANGED=$CHANGED"} python3 -c '
import os, signal, subprocess, sys
p = subprocess.Popen(["bash", sys.argv[2]], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                     start_new_session=True)
try:
    out, _ = p.communicate(timeout=float(sys.argv[1]))
except subprocess.TimeoutExpired:
    os.killpg(p.pid, signal.SIGKILL)
    out, _ = p.communicate()
    sys.stdout.buffer.write(out)
    sys.exit(124)
sys.stdout.buffer.write(out)
sys.exit(p.returncode)' "${MUAGBA_GATE_TIMEOUT:-1500}" "$CHECK")
STATUS=$?
DUR=$(( $(python3 -c 'import time;print(int(time.time()*1000))') - START_MS ))
if [ $STATUS -eq 124 ]; then
  python3 -c '
import json, sys
print(json.dumps({"systemMessage":
    f"Внимание: гейт хода не дождался .opencode/check.sh — не уложился в {sys.argv[1]} с. "
    "Зелёная ли проверка, неизвестно: ход отпущен без неё. Ускорьте check.sh "
    "или поднимите MUAGBA_GATE_TIMEOUT (и timeout хука)."}, ensure_ascii=False))' \
    "${MUAGBA_GATE_TIMEOUT:-1500}"
  stop_result timeout
  log_event gate decision=timeout limit_s="${MUAGBA_GATE_TIMEOUT:-1500}" duration_ms="$DUR"
  exit 0
fi
if [ $STATUS -eq 0 ]; then
  # Запоминаем, только если проверка сама не поменяла дерево: иначе
  # зелёным оказалось бы состояние, которое она не проверяла.
  if [ -n "$KEY" ] && [ "$(python3 "$KEYPY" key "$WORK" 2>/dev/null)" = "$KEY" ]; then
    remember "$KEY" "$EVENT"
  fi
  rm -f "$RED" 2>/dev/null
  stop_result pass
  log_event gate decision=pass duration_ms="$DUR" ${BASE:+changed="$(wc -l < "$CHANGED" | tr -d ' ')"}
  exit 0
fi

# Где упало: последняя строка-заголовок уровня `==> …`, если check.sh их
# печатает, иначе последняя непустая строка вывода. Повторяющаяся причина
# в журнале — кандидат в урок или правило.
FAILED_AT=$(printf '%s\n' "$OUTPUT" | python3 -c '
import sys
lines = [l.strip() for l in sys.stdin.read().splitlines() if l.strip()]
heads = [l for l in lines if l.startswith("==>")]
print((heads or lines or [""])[-1][:200])')

save_red "$STATUS" "$FAILED_AT" "$OUTPUT"
if is_question; then
  release_question "$STATUS"
  stop_result block
  log_event gate decision=released_on_question code="$STATUS" failed_at="$FAILED_AT" duration_ms="$DUR"
  exit 0
fi
block_message "$STATUS" "$OUTPUT" "$SETUP_NOTE"
stop_result block
log_event gate decision=block code="$STATUS" failed_at="$FAILED_AT" duration_ms="$DUR"
exit 2
