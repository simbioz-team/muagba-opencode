# Общие помощники хуков muagba-base. Подключается через `source`.
# Вход хука — JSON на stdin. Читаем один раз в HOOK_INPUT.

read_hook_input() {
  HOOK_INPUT=$(cat)
}

# jq_get <путь> — достать поле из HOOK_INPUT. Пусто, если нет.
# Используем python3, а не jq: он есть на любой машине разработчика,
# а лишняя зависимость в базе, которую копируют в каждый проект, не нужна.
jq_get() {
  printf '%s' "$HOOK_INPUT" | python3 -c '
import json, sys
path = sys.argv[1].split(".")
try:
    cur = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for key in path:
    if not isinstance(cur, dict) or key not in cur:
        sys.exit(0)
    cur = cur[key]
if cur is not None:
    print(cur if isinstance(cur, str) else json.dumps(cur, ensure_ascii=False))
' "$1" 2>/dev/null
}

# guards_off <каталог> — сняты ли ограничения агентов в его репозитории
# (guards_switch.py off). Пометка одна на репозиторий, в общем каталоге git.
guards_off() {
  local c
  c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
  if [ -n "$c" ]; then [ -f "$c/muagba-guards-off" ]; else [ -f "$1/.opencode/muagba-guards-off" ]; fi
}

# Корень проекта, где стартовала сессия.
project_dir() {
  printf '%s' "${MUAGBA_PROJECT_DIR:-${CLAUDE_PROJECT_DIR:-$PWD}}"
}

# Рабочая директория ЭТОГО вызова. В worktree-сессии она отличается от
# project_dir: корень сессии остаётся на основном checkout, а cwd едет за
# агентом. Всё, что проверяет файлы проекта, должно брать её.
work_dir() {
  local cwd
  cwd=$(jq_get cwd)
  printf '%s' "${cwd:-$(project_dir)}"
}

# Проект, которому принадлежит ФАЙЛ. Поднимаемся от него, пока не найдём
# .opencode/. Это важнее cwd сессии: правила, действующие на файл, — это
# правила того проекта, в котором файл лежит. Сессия может настраивать
# соседний каталог (скил настройки прямо это умеет), и тогда cwd указывает
# не туда: применялись бы правила чужого проекта, а то и захардкоженные
# умолчания. Найдено обкаткой.
#
# Исключение — каркас в репозитории самой базы (`template/` рядом с
# `package.json` и `scripts/`). Его `.opencode/protected-paths.txt` — исходник
# для проектов, а не правила репозитория базы: применённый к самому каркасу,
# он запрещал править то, что база и выпускает.
owner_dir() {
  local d
  d=$(dirname -- "$1" 2>/dev/null) || return 1
  while [ -n "$d" ] && [ "$d" != "/" ] && [ "$d" != "." ]; do
    if [ "$(basename -- "$d")" = template ] && { [ -f "$(dirname -- "$d")/package.json" ] || [ -d "$(dirname -- "$d")/plugins/muagba-base" ]; }; then
      d=$(dirname -- "$d")
      continue
    fi
    if [ -d "$d/.opencode" ] || [ -e "$d/.git" ] || [ -f "$d/.muagba/manifest.json" ]; then
      printf '%s' "$d"
      return 0
    fi
    d=$(dirname -- "$d")
  done
  return 1
}

# Шаблоны защищённых путей проекта, по одному на строку. Молчит, если проект
# список не завёл: база обязана быть no-op на неподготовленном проекте.
protected_patterns() {
  local list="$1/.opencode/protected-paths.txt"
  cat "$(dirname "${BASH_SOURCE[0]}")/../src/permissions/defaults/policy-paths.txt"
  if [ ! -f "$list" ] && [ "${2:-}" = "file" ]; then
    list="$(dirname "${BASH_SOURCE[0]}")/../src/permissions/defaults/protected-paths.txt"
  fi
  [ -f "$list" ] || return 0
  while IFS= read -r line; do
    line="${line%%#*}"; line="${line// /}"
    [ -n "$line" ] && printf '%s\n' "$line"
  done < "$list"
}

# mentions <текст> <шаблон> — встречается ли шаблон как путь, а не как кусок
# чужого слова. Простой поиск подстроки ловил `os.environ` шаблоном `.env` и
# отвергал любой heredoc, читающий переменные окружения: исполнители теряли
# по два прогона, пока не догадывались перейти на Edit. Совпадение считается,
# только если слева не буква-цифра-подчёркивание, а справа — то же самое, но
# лишь когда шаблон кончается словарным символом: у `.git/` граница уже стоит
# своим слэшем, и проверка справа запретила бы `.git/config`.
mentions() {
  local rest="$1" pat="$2" before pre post post_matters
  [ -n "$pat" ] || return 1
  case "${pat: -1}" in
    [A-Za-z0-9_]) post_matters=1 ;;
    *) post_matters=0 ;;
  esac
  while [[ "$rest" == *"$pat"* ]]; do
    before="${rest%%"$pat"*}"
    pre="${before: -1}"
    rest="${rest#*"$pat"}"
    post="${rest:0:1}"
    [[ "$pre" =~ [A-Za-z0-9_] ]] && continue
    [ "$post_matters" -eq 1 ] && [[ "$post" =~ [A-Za-z0-9_] ]] && continue
    return 0
  done
  return 1
}

# journal_path <cwd или owner_dir> [имя] — общий журнал нужного проекта.
journal_path() {
  python3 "$(dirname "${BASH_SOURCE[0]}")/runtime_paths.py" journal "$@" 2>/dev/null
}

# log_event <event> [ключ=значение ...] — строка в журнал агентов.
# Полный текст команды в журнал не попадает: только класс и шаблон пути.
log_event() {
  log_event_at "$(work_dir)" "$@"
}

log_event_at() {
  # Синтетические вызовы (предстартовая проверка) — не работа агента.
  [ -n "${MUAGBA_NO_LOG:-}" ] && return 0
  local cwd="$1" path branch
  shift
  path=$(journal_path "$cwd")
  [ -n "$path" ] || return 0
  # symbolic-ref знает имя и на ветке без коммитов, где rev-parse отдаёт
  # «HEAD»; отделённый HEAD — короткий хэш.
  branch=$(git -C "$cwd" symbolic-ref --short -q HEAD 2>/dev/null \
    || git -C "$cwd" rev-parse --short HEAD 2>/dev/null)
  printf '%s' "$HOOK_INPUT" | python3 -c '
import json, sys, datetime
try:
    d = json.load(sys.stdin)
except Exception:
    d = {}
rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds"),
       "event": sys.argv[1],
       "session_id": d.get("session_id"),
       "agent_type": d.get("agent_type") or None,
       "cwd": d.get("cwd"),
       "branch": sys.argv[2] or None}
for kv in sys.argv[3:]:
    k, _, v = kv.partition("=")
    rec[k] = v[:200]
print(json.dumps(rec, ensure_ascii=False))
' "$1" "$branch" "${@:2}" >> "$path" 2>/dev/null
  return 0
}
