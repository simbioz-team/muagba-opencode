#!/usr/bin/env bash
# run() с продолжением: считает шаги проверки и запоминает, на каком упали.
#
# Подключение в check.sh проекта — одной строкой вместо своего run():
#
#   . .opencode/check-run.sh
#
# Дальше всё как раньше: run <команда>. Механизм не знает, что за шаги, и не
# трогает их условия — только считает, сколько прошло, и что упало.
#
# MUAGBA_CHECK_RESUME=1 — начать с упавшего шага прошлого прогона. Пропуск
# безопасен, только если проверяется то же дерево и та же часть (быстрая или
# полная): хеш дерева и метка части лежат в состоянии. Дерево изменилось или
# часть другая — прогон с начала, без пропусков. Отметку «дерево проверено»
# пишет check.sh проекта, как и раньше; резюм её не подменяет.
#
# Состояние — $(git rev-parse --absolute-git-dir)/muagba-check-state, в git не
# попадает. После каждого зелёного шага там status=running, после падения —
# status=failed и номер шага: его и берёт следующий прогон с RESUME.
#
# «С той же группы» получается само: resume начинается с упавшего шага, а
# оставшиеся шаги группы идут за ним.

_muagba_step=0
_muagba_resume_at=0
_muagba_part=${MUAGBA_CHECK_PART:-${MUAGBA_GATE_EVENT:-full}}

_muagba_state_file() {
  local dir
  dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || dir=.git
  printf '%s/muagba-check-state' "$dir"
}

# Хеш дерева: коммит и всё, что отличается от него в рабочих файлах.
# Считаем один раз при подключении: тесты по ходу прогона создают временные
# файлы, и хеш, снятый после шага, уже не совпал бы с хешем на старте.
_muagba_tree_id() {
  local out
  out=$({ git rev-parse HEAD 2>/dev/null; git status --porcelain --untracked-files=no 2>/dev/null; })
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$out" | sha256sum | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s' "$out" | shasum -a 256 | cut -d' ' -f1
  else
    printf '%s' "$out" | cksum | cut -d' ' -f1
  fi
}

_muagba_tree=$(_muagba_tree_id)

# _muagba_write <status> <шаг> [подпись]
_muagba_write() {
  {
    printf 'tree=%s\n' "$_muagba_tree"
    printf 'part=%s\n' "$_muagba_part"
    printf 'status=%s\n' "$1"
    printf 'step=%s\n' "$2"
    printf 'label=%s\n' "${3:-}"
  } > "$(_muagba_state_file)" 2>/dev/null || return 0
}

_muagba_read() {  # <ключ> → значение из состояния
  sed -n "s/^$1=//p" "$(_muagba_state_file)" 2>/dev/null | head -n 1
}

if [ -n "${MUAGBA_CHECK_RESUME:-}" ]; then
  if [ -f "$(_muagba_state_file)" ] \
     && [ "$(_muagba_read status)" = failed ] \
     && [ "$(_muagba_read part)" = "$_muagba_part" ] \
     && [ "$(_muagba_read tree)" = "$_muagba_tree" ]; then
    _muagba_resume_at=$(_muagba_read step)
    case "$_muagba_resume_at" in ''|*[!0-9]*) _muagba_resume_at=0 ;; esac
    if [ "$_muagba_resume_at" -gt 0 ]; then
      printf 'проверка: продолжаю с шага %s — %s\n' \
        "$_muagba_resume_at" "$(_muagba_read label)"
    fi
  else
    printf 'проверка: состояние прошлого прогона не подходит (дерево или часть другие) — с начала\n'
  fi
fi

# run <команда…>: тот же контракт, что и у проекта, плюс учёт шагов.
run() {
  _muagba_run "$*" "$@"
}

# run_label <подпись> <команда…>: то же, но подпись своя — для шагов, которые
# проект запускает не напрямую, а через обёртку вроде run_in (команда в
# подкаталоге). Номер шага и продолжение считаются так же.
run_label() {
  local label=$1
  shift
  _muagba_run "$label" "$@"
}

_muagba_run() {
  local label=$1
  shift
  _muagba_step=$((_muagba_step + 1))
  if [ "$_muagba_step" -lt "$_muagba_resume_at" ]; then
    echo "==> $label (пропущено: зелёное в прошлом прогоне)"
    return 0
  fi
  echo "==> $label"
  if ! "$@"; then
    _muagba_write failed "$_muagba_step" "$label"
    echo "проверка: упал шаг $_muagba_step — продолжить с него: MUAGBA_CHECK_RESUME=1 $0" >&2
    exit 1
  fi
  _muagba_write running "$((_muagba_step + 1))"
}
