#!/usr/bin/env bash
# Прогон проверок хуков. Вызывается из CI и руками.
# Без него файлы случаев — декорация: лежат, но ничего не ловят.
set -uo pipefail
case "${1:-}" in
  "") ;;
  --hooks-only) ;;
  *) printf 'Использование: %s [--hooks-only]\n' "$0" >&2; exit 2 ;;
esac
# Тесты — песочница: не наследуем корень живой сессии из OpenCode-плагина,
# иначе журналы пишутся в настоящий проект, а в песочнице их нет.
unset MUAGBA_PROJECT_DIR
# Корень плагина из живой сессии: plugin-root отвечает им первым, и проба
# «пустой проект ничего не нашёл» видела бы сессию, а не песочницу.
unset MUAGBA_PLUGIN_ROOT
# Вложенные гейты задают свой режим и базу в каждой песочнице.
# Родительский Stop с режимом commit иначе пропускает проверки правок.
unset "${!MUAGBA_GATE_@}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS="$(dirname "$HERE")"
FAILED=0

# Хуки пишут журнал в проект сессии, а без CLAUDE_PROJECT_DIR им становится
# текущий каталог — корень базы, где .opencode/logs/ заведён. Прогон писал бы в
# настоящий журнал. По умолчанию — пустая песочница без .opencode/logs/.
SANDBOX=$(mktemp -d)
export CLAUDE_PROJECT_DIR="$SANDBOX"

cmp "$SCRIPTS/../.opencode/doc-config.json" "$SCRIPTS/../.claude/doc-config.json" || FAILED=1
if [ "${1:-}" != --hooks-only ]; then
  # В адресных группах этот сторож уже выполняет проверка repository.
  bash "$HERE/paths.sh" || FAILED=1
  python3 "$HERE/test_delivery.py" || FAILED=1
fi

fail() { printf 'СБОЙ  %s\n      %s\n' "$1" "$2"; FAILED=1; }

detail() {  # <корень> <id пробы> → detail пробы
  (cd "$1" && python3 "$SCRIPTS/setup_state.py" --json 2>/dev/null) | python3 -c "
import json,sys
d=json.load(sys.stdin)
print(next((p.get('detail','') for s in d['stages'] for p in s['probes'] if p['id']=='$2'), 'НЕТ'))"
}

verdict() {  # <корень> <id пробы> → verdict пробы
  (cd "$1" && python3 "$SCRIPTS/setup_state.py" --json 2>/dev/null) | python3 -c "
import json,sys
d=json.load(sys.stdin)
print(next((p['verdict'] for s in d['stages'] for p in s['probes'] if p['id']=='$2'), 'НЕТ'))"
}

# --- guard-bash: разбор rm ---------------------------------------------------
# rm_danger.py печатает опасную цель и выходит с 1; молчит и 0 — команда чиста.
while IFS=$'\t' read -r verdict command; do
  [ -z "${verdict:-}" ] && continue
  out=$(printf '%s' "$command" | python3 "$SCRIPTS/rm_danger.py"); code=$?
  case "$verdict" in
    BLOCK) [ "$code" -eq 1 ] || fail "rm: ждали блокировку" "$command" ;;
    OK)    [ "$code" -eq 0 ] || fail "rm: ложное срабатывание на '$out'" "$command" ;;
    *)     fail "rm: неизвестный вердикт '$verdict'" "$command" ;;
  esac
done < "$HERE/rm_cases.tsv"

# --- write_targets: во что пишет команда -------------------------------------
# «-» в первой колонке значит «целей быть не должно».
while IFS=$'\t' read -r want command; do
  [ -z "${want:-}" ] && continue
  got=$(printf '%s' "$command" | python3 "$SCRIPTS/write_targets.py" | tr '\n' ' ')
  if [ "$want" = "-" ]; then
    [ -z "${got// /}" ] || fail "write_targets: ждали пусто, получили '$got'" "$command"
  else
    case " $got " in *" $want "*) ;; *) fail "write_targets: нет '$want' в '$got'" "$command" ;; esac
  fi
done < "$HERE/write_cases.tsv"

# --- cmd_danger: разрушительные команды по argv, а не по упоминанию ---------
while IFS=$'\t' read -r want command; do
  [ -z "${want:-}" ] && continue
  # Проверяем включённую защиту в песочнице независимо от guards off в дереве разработчика.
  python3 -c 'import json,sys;print(json.dumps({"tool_input":{"command":sys.argv[1]},"cwd":sys.argv[2]}))' "$command" "$SANDBOX" \
    | bash "$SCRIPTS/guard-bash.sh" >/dev/null 2>&1
  code=$?
  got=OK; [ "$code" -eq 2 ] && got=BLOCK
  [ "$got" = "$want" ] || fail "cmd_danger: ждали $want, вышло $got" "$command"
done < "$HERE/cmd_cases.tsv"

# --- protect-paths: защищённые и записываемые один раз пути ------------------
PROJ=$(mktemp -d)
trap 'rm -rf "$PROJ"' EXIT
mkdir -p "$PROJ/.opencode"
# Список берём из шаблона: проверяем ровно то, что получит новый проект.
cp "$SCRIPTS/../template/.opencode/protected-paths.txt" "$PROJ/.opencode/"

while IFS=$'\t' read -r verdict state rel; do
  [ -z "${verdict:-}" ] && continue
  target="$PROJ/$rel"
  mkdir -p "$(dirname "$target")"
  rm -f "$target"
  [ "$state" = "exists" ] && : > "$target"
  printf '{"tool_input":{"file_path":"%s"},"cwd":"%s"}' "$target" "$PROJ" \
    | CLAUDE_PROJECT_DIR="$PROJ" bash "$SCRIPTS/protect-paths.sh" >/dev/null 2>&1
  code=$?
  case "$verdict" in
    BLOCK) [ "$code" -eq 2 ] || fail "protect: ждали запрет, код $code" "$state $rel" ;;
    ALLOW) [ "$code" -eq 0 ] || fail "protect: ждали проход, код $code" "$state $rel" ;;
    *)     fail "protect: неизвестный вердикт '$verdict'" "$rel" ;;
  esac
done < "$HERE/protect_cases.tsv"

# --- protect-paths: файл в соседнем проекте ---------------------------------
# Сессия в одном каталоге, файл в другом. Раскладка не надуманная: скил
# настройки умеет принимать путь к проекту, а оркестратор держит несколько
# репозиториев из одной сессии. Раньше применялись правила проекта сессии.
SESS=$(mktemp -d); TGT=$(mktemp -d)
mkdir -p "$SESS/.opencode" "$TGT/.opencode" "$TGT/docs"
cp "$SCRIPTS/../template/.opencode/protected-paths.txt" "$TGT/.opencode/" 2>/dev/null
: > "$TGT/.env"; : > "$TGT/.env.example"; : > "$TGT/uv.lock"; : > "$TGT/docs/readme.md"
cross() {
  printf '{"tool_input":{"file_path":"%s"},"cwd":"%s"}' "$1" "$SESS" \
    | CLAUDE_PROJECT_DIR="$SESS" bash "$SCRIPTS/protect-paths.sh" >/dev/null 2>&1
  local code=$?
  [ "$code" -eq "$2" ] || fail "protect-paths через каталоги: код $code, ждали $2" "$1"
}
cross "$TGT/.env"          2
cross "$TGT/.env.example"  0
cross "$TGT/uv.lock"       2
cross "$TGT/docs/readme.md" 0
rm -rf "$SESS" "$TGT"

# --- setup_state: прогон по чистому каркасу ---------------------------------
# Ловит пробу, которая падает с исключением. Для этого и нужен свежий каркас:
# в нём почти всё красное, то есть задействованы все ветки разбора.
TEMPLATE="$SCRIPTS/../template"
if [ -d "$TEMPLATE" ]; then
  FRESH=$(mktemp -d)
  cp -r "$TEMPLATE/." "$FRESH/"
  git -C "$FRESH" init -q
  OUT=$(cd "$FRESH" && python3 "$SCRIPTS/setup_state.py" --fast 2>&1); CODE=$?
  rm -rf "$FRESH"
  [ "$CODE" -eq 0 ] || fail "setup_state: код $CODE на чистом каркасе" "$OUT"
  printf '%s' "$OUT" | grep -q 'проба упала' \
    && fail "setup_state: проба упала с исключением" \
            "$(printf '%s' "$OUT" | grep 'проба упала')"
  printf '%s' "$OUT" | grep -q 'Продолжить с Э0' \
    || fail "setup_state: чистый каркас должен начинаться с Э0" "$(printf '%s' "$OUT" | tail -3)"
fi

# --- copy_template: каркас в непустой проект не затирает ---------------------
# Каркас OpenCode не содержит CLAUDE.md: свод — AGENTS.md. Существующий
# CLAUDE.md проекта не трогается, как и его .gitignore и журнал агентов.
if [ -d "$TEMPLATE" ]; then
  DEST=$(mktemp -d)
  mkdir -p "$DEST/.opencode/logs"
  printf '# Мой свод правил\n' > "$DEST/CLAUDE.md"
  printf 'node_modules/\n' > "$DEST/.gitignore"
  printf '{}\n' > "$DEST/.opencode/logs/agents.jsonl"

  OUT=$(cd "$DEST" && python3 "$SCRIPTS/copy_template.py" --dry-run 2>&1); CODE=$?
  [ "$CODE" -eq 0 ] || fail "copy_template --dry-run: код $CODE" "$OUT"
  [ "$(find "$DEST" -type f | wc -l)" -eq 3 ] \
    || fail "copy_template --dry-run скопировал файлы" "$OUT"

  OUT=$(cd "$DEST" && python3 "$SCRIPTS/copy_template.py" 2>&1)
  grep -q 'Мой свод правил' "$DEST/CLAUDE.md" \
    || fail "copy_template затёр CLAUDE.md проекта" "$OUT"
  grep -q 'node_modules' "$DEST/.gitignore" \
    || fail "copy_template затёр .gitignore проекта" "$OUT"
  [ -s "$DEST/.opencode/logs/agents.jsonl" ] \
    || fail "copy_template затёр журнал агентов" "$OUT"
  [ -f "$DEST/opencode.jsonc" ] \
    || fail "copy_template не положил opencode.jsonc" "$OUT"
  [ -f "$DEST/AGENTS.md" ] && [ -f "$DEST/.opencode/plugin-root" ] && [ ! -e "$DEST/.opencode/check.sh" ] \
    || fail "copy_template не слил каталог .opencode/" "$OUT"

  # Повторный проход не перезаписывает свой AGENTS.md.
  printf '# Мой AGENTS\n' > "$DEST/AGENTS.md"
  OUT=$(cd "$DEST" && python3 "$SCRIPTS/copy_template.py" 2>&1)
  grep -q 'Мой AGENTS' "$DEST/AGENTS.md" \
    || fail "copy_template перезаписал AGENTS.md проекта" "$OUT"

  # Конфиг прав проекта не перезаписывается следующим запуском каркаса.
  printf '{"permissions":[]}\n' > "$DEST/opencode.jsonc"
  OUT=$(cd "$DEST" && python3 "$SCRIPTS/copy_template.py" 2>&1)
  [ "$(cat "$DEST/opencode.jsonc")" = '{"permissions":[]}' ] \
    || fail "copy_template перезаписал opencode.jsonc проекта" "$OUT"

  # AGENTS.md — ссылка на CLAUDE.md: совпадение обязано быть названо ссылкой.
  LINKED=$(mktemp -d)
  printf '# Мой свод правил\n' > "$LINKED/CLAUDE.md"
  ln -s CLAUDE.md "$LINKED/AGENTS.md"
  OUT=$(cd "$LINKED" && python3 "$SCRIPTS/copy_template.py" --dry-run 2>&1)
  printf '%s' "$OUT" | grep -q '^  AGENTS.md  (ссылка → CLAUDE.md)$' \
    || fail "copy_template: AGENTS.md-ссылка не названа ссылкой" "$OUT"
  rm -rf "$LINKED"
  rm -rf "$DEST"
fi

OUT=$(python3 "$SCRIPTS/tests/test_template_permissions.py" 2>&1) \
  || fail "базовые разрешения каркаса OpenCode" "$OUT"

# --- check_specs: форма артефактов фичи --------------------------------------
# Форму, которую ничего не проверяет, не держит даже её автор: проект, заведший
# такую проверку, нашёл ею 23 расхождения в собственных спеках.
SP=$(mktemp -d)
mkdir -p "$SP/docs"
printf '### I. Раз\nт\n### II. Два\nт\n' > "$SP/docs/constitution.md"
OUT=$(cd "$SP" && python3 "$SCRIPTS/check_specs.py" 2>&1); CODE=$?
[ "$CODE" -eq 0 ] || fail "check_specs: проект без specs/ не находка, код $CODE" "$OUT"

mkdir -p "$SP/specs/001-x"
printf -- '- **status:** active\n\n- R1. КОГДА а СИСТЕМА ДОЛЖНА б\n  Проверка: тест\n' > "$SP/specs/001-x/spec.md"
printf -- '## Сверка с конституцией\n\n| Принцип | Как |\n|---|---|\n| I | ок |\n' > "$SP/specs/001-x/plan.md"
printf -- '- [ ] T001 сделать → результат\n' > "$SP/specs/001-x/tasks.md"
OUT=$(cd "$SP" && python3 "$SCRIPTS/check_specs.py" 2>&1); CODE=$?
[ "$CODE" -eq 1 ] || fail "check_specs: сломанная спека должна давать код 1, дала $CODE" "$OUT"
for want in 'нет принципа II' 'не ссылается на требование' 'нет строки «Файлы:»' 'требования без задачи'; do
  printf '%s' "$OUT" | grep -q "$want" || fail "check_specs: не поймано «$want»" "$OUT"
done

# Принципы читаются из конституции проекта, а не из константы: убрали принцип —
# сверять по нему перестали.
printf '### I. Раз\nт\n' > "$SP/docs/constitution.md"
OUT=$(cd "$SP" && python3 "$SCRIPTS/check_specs.py" 2>&1)
printf '%s' "$OUT" | grep -q 'нет принципа II' \
  && fail "check_specs: список принципов зашит, а не читается из конституции" "$OUT"

printf -- '- [ ] T001 сделать → результат [R1]\n  Файлы: a.py\n' > "$SP/specs/001-x/tasks.md"
OUT=$(cd "$SP" && python3 "$SCRIPTS/check_specs.py" 2>&1); CODE=$?
[ "$CODE" -eq 0 ] || fail "check_specs: правильная спека должна проходить" "$OUT"

# Находки проекта narta на форме базы. Требования — только в своём разделе:
# `- R1.` в нумерации решений иначе становилась требованием без проверки.
spec() { printf -- '- **status:** %s\n\n## Требования\n\n- R1. КОГДА а СИСТЕМА ДОЛЖНА б\n  Проверка: тест\n\n%s\n' "$1" "$2" \
  > "$SP/specs/001-x/spec.md"; (cd "$SP" && python3 "$SCRIPTS/check_specs.py" 2>&1); }
OUT=$(spec active '## Решения по умолчанию

- R2. взяли uuid
  Почему: так проще')
printf '%s' "$OUT" | grep -q 'R2' && fail "check_specs: R в решениях принята за требование" "$OUT"
# Открытые вопросы при active — находка; «нет» — пусто.
OUT=$(spec active '## Открытые вопросы

- Кто владелец схемы?')
printf '%s' "$OUT" | grep -q '«Открытые вопросы» не пуст' \
  || fail "check_specs: active при открытых вопросах пропущен" "$OUT"
OUT=$(spec active '## Открытые вопросы

нет')
printf '%s' "$OUT" | grep -q 'Открытые вопросы' && fail "check_specs: «нет» принято за вопрос" "$OUT"
OUT=$(spec draft '## Открытые вопросы

- Кто владелец схемы?')
printf '%s' "$OUT" | grep -q 'Открытые вопросы' && fail "check_specs: draft с вопросами — не находка" "$OUT"
# Решение, которое человек должен увидеть, не даёт поставить active.
OUT=$(spec active '## Решения по умолчанию

- Д1. роли БД — app и migrator
  Почему: стандартно
  Альтернатива: одна роль
  Спросить: да')
printf '%s' "$OUT" | grep -q '«Спросить: да»' \
  || fail "check_specs: active при «Спросить: да» пропущен" "$OUT"
# «Проверка:» отдельным пунктом — не проверка требования.
printf -- '- **status:** draft\n\n## Требования\n\n- R1. КОГДА а СИСТЕМА ДОЛЖНА б\n- Проверка: тест\n' > "$SP/specs/001-x/spec.md"
OUT=$(cd "$SP" && python3 "$SCRIPTS/check_specs.py" 2>&1)
printf '%s' "$OUT" | grep -q 'у R1 нет «Проверка:»' \
  || fail "check_specs: «Проверка:» отдельным пунктом засчитана" "$OUT"
rm -rf "$SP"

# --- setup_state: честно пустая папка ---------------------------------------
# Состояние «до Э0»: ни .git, ни .opencode/. Это первая команда конвейера на
# самом обычном новом проекте, и она обязана отвечать JSON'ом, а не падать.
EMPTY=$(mktemp -d)
OUT=$(cd "$EMPTY" && python3 "$SCRIPTS/setup_state.py" --json 2>&1); CODE=$?
rm -rf "$EMPTY"
[ "$CODE" -eq 0 ] || fail "setup_state: код $CODE на пустой папке" "$OUT"
printf '%s' "$OUT" | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("next_stage")=="Э0" else 1)' 2>/dev/null \
  || fail "setup_state: на пустой папке ждали JSON с next_stage Э0" "$(printf '%s' "$OUT" | head -3)"

# Дом проектом не считается: подъём вверх когда-то объявлял корнем его и писал
# в глобальный ~/.claude/setup.json.
OUT=$(cd "$HOME" && python3 "$SCRIPTS/setup_state.py" --json 2>&1); CODE=$?
[ "$CODE" -eq 2 ] || fail "setup_state: в домашнем каталоге ждали отказ, код $CODE" "$OUT"

# --- check.ci: PR-триггер запускает сборку с любой ветки ---------------------
# Каркас несёт ci.yml с `push: branches: [main]` и голым `pull_request:`.
# Проба смотрела только push.branches и краснела на каждой ветке фичи — то
# есть ругалась на файл, который база сама и кладёт.
CB=$(mktemp -d); mkdir -p "$CB/.github/workflows" "$CB/.opencode"
cp "$HERE/../../../template/.github/workflows/ci.yml" "$CB/.github/workflows/ci.yml" 2>/dev/null \
  || printf 'on:\n  push:\n    branches: [main]\n  pull_request:\n\njobs:\n  c:\n    steps:\n      - run: ./.opencode/check.sh\n' > "$CB/.github/workflows/ci.yml"
printf 'echo ok\n' > "$CB/.opencode/check.sh"
( cd "$CB" && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm x \
  && git checkout -qb feat/008-something )
[ "$(verdict "$CB" check.ci)" = "ok" ] \
  || fail "check.ci: PR-триггер без ограничения по веткам не признан" "$(detail "$CB" check.ci)"

# `pull_request: branches:` — это базы PR, а не ветки работы. Фича-ветка,
# уходящая PR-ом в существующую базу, CI проходит. Прежде этот случай
# считался красным — тест закреплял ошибку пробы. Нашёл проект narta:
# `pull_request: branches: [develop, main]`, работа в setup/e7-confirm.
ci_yml() {  # <тело on:> → ci.yml
  printf 'on:\n%s\njobs:\n  c:\n    steps:\n      - run: ./.opencode/check.sh\n' "$1" \
    > "$CB/.github/workflows/ci.yml"
}
( cd "$CB" && git branch -q -f develop )
ci_yml '  push:
    branches: [develop, main]
  pull_request:
    branches: [develop, main]'
detail "$CB" check.ci | grep -q 'PR из feat/008-something в develop' \
  || fail "check.ci: PR в существующую базу не признан" "$(detail "$CB" check.ci)"
# Список веток столбиком — та же семантика.
ci_yml '  pull_request:
    branches:
      - develop'
detail "$CB" check.ci | grep -q 'PR из feat/008-something в develop' \
  || fail "check.ci: база PR списком не прочитана" "$(detail "$CB" check.ci)"
# Базы нет ни одной — тот самый master при ci на main: краснеть по делу.
ci_yml '  push:
    branches: [trunk]
  pull_request:
    branches: [trunk]'
detail "$CB" check.ci | grep -q 'а работа идёт в feat/008-something' \
  || fail "check.ci: несуществующая база принята" "$(detail "$CB" check.ci)"
# Работа прямо в базе, а push на неё не настроен: PR в себя не бывает.
( cd "$CB" && git checkout -q develop )
ci_yml '  pull_request:
    branches: [develop]'
detail "$CB" check.ci | grep -q 'а работа идёт в develop' \
  || fail "check.ci: работа в единственной базе без push принята" "$(detail "$CB" check.ci)"
# push по шаблону.
( cd "$CB" && git checkout -qb release/1.2 )
ci_yml '  push:
    branches: ["release/**"]'
detail "$CB" check.ci | grep -q 'push в release/1.2' \
  || fail "check.ci: шаблон release/** не сработал" "$(detail "$CB" check.ci)"
rm -rf "$CB"

# --- observe.log: пробы гоняют и в рабочем дереве ----------------------------
# .opencode/logs/ в игноре и в дерево не копируется, поэтому журнала там нет
# никогда. Журнал ведётся в проекте сессии, дерево — её временный checkout.
WT=$(mktemp -d); mkdir -p "$WT/main/.opencode/logs"
( cd "$WT/main" && git init -q && printf 'x\n' > a.txt && git add -A \
  && git -c user.email=t@t -c user.name=t commit -qm x \
  && git worktree add -q ../tree -b wt 2>/dev/null )
printf '{"event": "SubagentStart", "agent_type": "x"}\n' > "$WT/main/.opencode/logs/agents.jsonl"
if [ -d "$WT/tree" ]; then
  [ "$(verdict "$WT/tree" observe.log)" = "ok" ] \
    || fail "observe.log: в рабочем дереве не найден журнал основного checkout" \
            "$(detail "$WT/tree" observe.log)"
fi
rm -rf "$WT"

# --- product.audit не протухает от пополнения словаря ------------------------
# Словарь пополняют агенты на каждой фиче. Держать его в watch значит
# переспрашивать «это мой текст» восемь раз за восемь фич.
PA=$(mktemp -d); mkdir -p "$PA/docs/product"
for f in mission roadmap glossary; do printf 'Текст %s.\n' "$f" > "$PA/docs/product/$f.md"; done
( cd "$PA" && python3 "$SCRIPTS/setup_state.py" confirm product.audit --note t >/dev/null 2>&1 )
[ "$(verdict "$PA" product.audit)" = "ok" ] \
  || fail "product.audit: подтверждение не записалось" "$(detail "$PA" product.audit)"
printf 'Текст glossary.\nНовый термин.\n' > "$PA/docs/product/glossary.md"
[ "$(verdict "$PA" product.audit)" = "ok" ] \
  || fail "product.audit: протухло от правки словаря" "$(detail "$PA" product.audit)"
printf 'Переписанный замысел.\n' > "$PA/docs/product/mission.md"
[ "$(verdict "$PA" product.audit)" = "ok" ] \
  && fail "product.audit: правка замысла обязана ронять подтверждение" "$(detail "$PA" product.audit)"

# Подпись, сделанная ДО сужения списка, несёт лишний файл. Сверка по
# объединению старого и нового списков числила снятый файл изменённым
# навсегда: сужение не действовало, пока не переподпишут.
printf 'Текст mission.\n' > "$PA/docs/product/mission.md"
( cd "$PA" && python3 "$SCRIPTS/setup_state.py" confirm product.audit --note t >/dev/null 2>&1 )
python3 - "$PA" <<'EOPY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1]) / ".opencode" / "setup.json"
d = json.loads(p.read_text(encoding="utf-8"))
d["confirmed"]["product.audit"]["fingerprint"]["docs/product/glossary.md"] = "deadbeef"
p.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
EOPY
[ "$(verdict "$PA" product.audit)" = "ok" ] \
  || fail "product.audit: файл, снятый из наблюдения, числится изменённым" "$(detail "$PA" product.audit)"

# А файл, попавший в наблюдение после подписи, обязан ронять: под ним
# человек не подписывался.
python3 - "$PA" <<'EOPY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1]) / ".opencode" / "setup.json"
d = json.loads(p.read_text(encoding="utf-8"))
d["confirmed"]["product.audit"]["fingerprint"].pop("docs/product/roadmap.md", None)
p.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
EOPY
[ "$(verdict "$PA" product.audit)" = "ok" ] \
  && fail "product.audit: неподписанный файл в наблюдении принят за подтверждённый" "$(detail "$PA" product.audit)"
rm -rf "$PA"

# --- check.ci-ran: гейт не требует невозможного -------------------------------
# Рабочий процесс, который ни разу не запускался, — обещание, а не арбитр. Но
# локальный bare-репозиторий процессов не запускает, и требовать от него
# зелёный прогон значило бы повторить ошибку, которую чинили у защиты ветки.
CI=$(mktemp -d); mkdir -p "$CI/.github/workflows" "$CI/.opencode"
printf 'on: push\njobs:\n  t:\n    steps:\n      - run: ./.opencode/check.sh\n' > "$CI/.github/workflows/ci.yml"
printf 'echo ok\n' > "$CI/.opencode/check.sh"
( cd "$CI" && git init -q && git remote add origin /tmp/whatever.git )
( cd "$CI" && python3 "$SCRIPTS/setup_state.py" trait remote=true >/dev/null 2>&1 )
[ "$(verdict "$CI" check.ci-ran)" = "skip" ] \
  || fail "check.ci-ran: локальный remote процессов не запускает, проба обязана пропускаться" \
          "$(detail "$CI" check.ci-ran)"

( cd "$CI" && git remote set-url origin https://github.com/x/y.git )
[ "$(verdict "$CI" check.ci-ran)" = "skip" ] \
  && fail "check.ci-ran: на хостинге с процессами проба обязана спрашивать" \
          "$(detail "$CI" check.ci-ran)"
rm -rf "$CI"

# --- guard-bash: запись по вычисленному пути ---------------------------------
# Статический разбор вычисленный путь не видит. Дыру нашли на себе: правка
# защищённого docs/workflow.md через heredoc, где путь собирался как
# Path(name)/"docs"/"workflow.md", прошла мимо хука.
GB=$(mktemp -d); mkdir -p "$GB/.opencode"
printf '.env\n!.env.example\n.git/\ndocs/workflow.md\n+docs/sources/\n' > "$GB/.opencode/protected-paths.txt"
guard() {  # <код python> → OK|BLOCK
  printf '{"tool_input":{"command":%s},"cwd":"%s"}' \
    "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$GB" \
    | bash "$SCRIPTS/guard-bash.sh" >/dev/null 2>&1
  [ $? -eq 2 ] && echo BLOCK || echo OK
}
[ "$(guard 'python3 - <<PY
import pathlib
for n in ("a","b"):
    (pathlib.Path(n)/"docs"/"workflow.md").write_text("x")
PY')" = "BLOCK" ] || fail "guard-bash: вычисленный путь к защищённому файлу пропущен" ""

[ "$(guard 'python3 -c "import pathlib; pathlib.Path(\"report.md\").write_text(\"x\")"')" = "OK" ] \
  || fail "guard-bash: безобидная запись заблокирована" ""

# Запись в литеральную цель плюс упоминание защищённого пути в данных — не
# запись в защищённый путь. Строковый s.replace(a, b) принимался за
# Path.replace и объявлял цель вычисленной. Нашёл narta на Э11: скрипт
# правки спеки с «grep … .env» в тексте блокировался как запись в .env.
[ "$(guard "python3 - <<'EOF'
s = open('spec.md').read()
s = s.replace('старое', 'Проверка: grep ^PORT .env')
open('spec.md','w').write(s)
EOF")" = "OK" ] || fail "guard-bash: литеральная запись с .env в данных заблокирована" ""
# А цель-переменная и replace с одним аргументом — по-прежнему вычисленная.
[ "$(guard "python3 - <<'EOF'
p = '.e' + 'nv'  # .env
open(p,'w').write('x')
EOF")" = "BLOCK" ] || fail "guard-bash: open(переменная) с упоминанием .env пропущен" ""
[ "$(guard "python3 - <<'EOF'
import pathlib
pathlib.Path('tmp').replace(target)  # target = .env
EOF")" = "BLOCK" ] || fail "guard-bash: Path.replace(цель) с упоминанием .env пропущен" ""
# Литеральная цель переименования — сама цель: раньше её ловил маркер на всё.
[ "$(guard "python3 -c \"from pathlib import Path; Path('x').replace('.env')\"")" = "BLOCK" ] \
  || fail "guard-bash: Path.replace('.env') пропущен" ""

# Составные конструкции оболочки. Разбор резал только по ; && || |, и
# команда внутри if/цикла/группы начиналась с then, do, { — `cp` в ней не
# узнавался. Защищённый .env так записали на Э5 проекта narta.
while IFS= read -r c; do
  [ "$(guard "$c")" = "BLOCK" ] || fail "guard-bash: запись в .env внутри конструкции пропущена" "$c"
done <<'CASES'
if [ ! -f .env ]; then cp .env.example .env; fi
while false; do cp a .env; done
for f in a; do cp $f .env; done
{ cp .env.example .env; }
( cp .env.example .env )
echo $(cp .env.example .env)
case x in x) cp .env.example .env;; esac
CASES
# Перевод строки — разделитель. Прежде вторая строка считалась аргументами
# первой: `echo hi` и `cp … .env` проходили как один безобидный echo.
[ "$(guard 'echo hi
cp .env.example .env')" = "BLOCK" ] || fail "guard-bash: вторая строка команды не разобрана" ""
# `<<` внутри кавычек — не heredoc: иначе следующие строки проглатывались бы
# как его тело вместе с командами.
[ "$(guard 'echo "<<X"
cp .env.example .env
X')" = "BLOCK" ] || fail "guard-bash: heredoc из кавычек проглотил команду" ""
# А тело настоящего heredoc — данные: слова в нём командами не считаются.
[ "$(guard 'cat <<EOF > notes.md
then cp .env.example .env
EOF')" = "OK" ] || fail "guard-bash: текст heredoc принят за команду" ""

# Чтение защищённого файла без записи блокировать не за что.
[ "$(guard 'python3 -c "import pathlib; print(pathlib.Path(\"docs/workflow.md\").read_text())"')" = "OK" ] \
  || fail "guard-bash: чтение защищённого файла принято за запись" ""

# Исключение должно переживать проверку по упоминанию: .env.example не .env.
[ "$(guard 'python3 - <<PY
import pathlib
p = pathlib.Path(".env.example")
p.write_text("KEY=")
PY')" = "OK" ] || fail "guard-bash: .env.example заблокирован шаблоном .env" ""

# Шаблон обязан стоять на границе пути, а не просто входить подстрокой.
# `.env` попадало внутрь `os.environ`, и любой heredoc, читающий переменные
# окружения, отвергался: исполнители теряли по два прогона, пока не
# догадывались перейти на Edit. Нашёл сосед, доводивший проект на базе.
[ "$(guard 'python3 - <<PY
import os, pathlib
pathlib.Path("notes.md").write_text(os.environ["API_KEY"])
PY')" = "OK" ] || fail "guard-bash: os.environ принят за защищённый .env" ""

# Обратная сторона: граница не должна открыть то, что было закрыто. У
# шаблона, кончающегося слэшем, проверка справа не применяется — иначе
# '.git/' перестал бы ловить '.git/config'.
[ "$(guard 'echo x > .git/config')" = "BLOCK" ] \
  || fail "guard-bash: запись в .git/config прошла" ""
[ "$(guard 'python3 -c "import os; os.environ.clear()"')" = "OK" ] \
  || fail "guard-bash: команда без записи заблокирована" ""
rm -rf "$GB"

# --- branch_rules: единый источник имён веток и деревьев ---------------------
# Правила читает guard, dispatch, уборщик и проба setup. Разошедшийся шаблон
# молчит: ветка называется одним именем, дерево ищется другим.
BR=$(mktemp -d); mkdir -p "$BR/.opencode"
cp "$SCRIPTS/../template/.opencode/branch-rules.json" "$BR/.opencode/"
br() { python3 "$SCRIPTS/branch_rules.py" --cwd "$BR" "$@"; }
br validate >/dev/null || fail "branch_rules: дефолт каркаса не проходит validate" "$(br validate 2>&1)"
for b in feature/001-x fix/t-1507 task/feature/001-x/t010 task/fix/t-1507/t-1507 release-1.2.3 main develop; do
  br check-branch "$b" >/dev/null || fail "branch_rules: верная ветка отвергнута" "$b"
done
for b in wip/1 feature/ release-x 'feature/a b' task/fix/x/123 fix/T-1507 feature/a--b; do
  br check-branch "$b" >/dev/null 2>&1 && fail "branch_rules: неверная ветка принята" "$b"
done
OUT=$(br check-branch wip/1 2>&1); CODE=$?
[ "$CODE" -eq 2 ] || fail "branch_rules: неверная ветка дала код $CODE, ждали 2" "$OUT"
printf '%s' "$OUT" | grep -q 'feature/<key>' \
  || fail "branch_rules: причина не назвала ожидаемый шаблон" "$OUT"
for w in feature-001-x fix-T-9 agent-reviewer muagba-implementer-42 .claude/worktrees/old; do
  br worktree-match "$w" >/dev/null || fail "branch_rules: дерево не узнано" "$w"
done
br worktree-match random-tree >/dev/null 2>&1 && fail "branch_rules: чужое дерево принято" "random-tree"
[ "$(br worktree-patterns | tr '\n' ' ')" = "agent-* muagba-* feature-* fix-* task-* hotfix-* .claude/worktrees/* " ] \
  || fail "branch_rules: набор шаблонов деревьев" "$(br worktree-patterns)"
# Нет проектного файла — действует дефолт каркаса, а не отказ.
NB=$(mktemp -d)
python3 "$SCRIPTS/branch_rules.py" --cwd "$NB" validate >/dev/null \
  || fail "branch_rules: без проектного файла дефолт каркаса не прочитан" ""
# Битые правила — код 2, а не «нет файла»: разница между «не завёл» и «сломал».
BAD=$(mktemp -d); mkdir -p "$BAD/.opencode"
printf '{"protected":[],"branches":{"x":"x"},"key":"[","worktrees":{}}' > "$BAD/.opencode/branch-rules.json"
python3 "$SCRIPTS/branch_rules.py" --cwd "$BAD" validate >/dev/null 2>&1; CODE=$?
[ "$CODE" -eq 2 ] || fail "branch_rules: битая схема дала код $CODE, ждали 2" ""
rm -rf "$BR" "$NB" "$BAD"

# --- branch_guard: создание ветки не по шаблону ------------------------------
# Лексер, а не grep: `echo "git switch -c x"` — не команда, а
# `git status && git checkout -b x` — команда. Имена берутся из того же файла.
BG=$(mktemp -d); mkdir -p "$BG/.opencode"
cp "$SCRIPTS/../template/.opencode/branch-rules.json" "$BG/.opencode/"
bgv() {  # <команда> → код хука
  printf '{"tool_input":{"command":%s},"cwd":"%s"}' \
    "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$BG" \
    | bash "$SCRIPTS/branch_guard.sh" >/dev/null 2>&1; echo $?
}
while IFS= read -r c; do
  [ "$(bgv "$c")" = 0 ] || fail "branch_guard: верная команда заблокирована" "$c"
done <<'CASES'
git switch -c feature/001-x
git switch --create fix/2
git checkout -b fix/3
git checkout -B feature/4
git branch feature/5
git worktree add -b feature/6 ../w
git switch main
git checkout main
git branch -a
git branch -d old
echo "git switch -c wip/1"
CASES
while IFS= read -r c; do
  [ "$(bgv "$c")" = 2 ] || fail "branch_guard: неверная ветка пропущена" "$c"
done <<'CASES'
git switch -c wip/1
git branch -m feature/ok invalid
git branch -C feature/ok invalid
git push origin task/feature/ok/t010
git update-ref refs/heads/bad HEAD
git switch --force-create invalid
git checkout -b "feature/bad name"
git branch wip/2
git worktree add -b wip/3 ../w
git -C . switch -c wip/4
git status && git checkout -b wip/5
if true; then git switch -c wip/6; fi
CASES
OUT=$(printf '{"tool_input":{"command":"git switch -c wip/1"},"cwd":"%s"}' "$BG" \
  | bash "$SCRIPTS/branch_guard.sh" 2>&1); CODE=$?
[ "$CODE" -eq 2 ] && printf '%s' "$OUT" | grep -q 'feature/<key>' \
  || fail "branch_guard: отказ не назвал ожидаемый шаблон" "$OUT"
# Нет проектного файла — no-op, даже на явно неверном имени.
NB=$(mktemp -d)
printf '{"tool_input":{"command":"git switch -c wip/1"},"cwd":"%s"}' "$NB" \
  | bash "$SCRIPTS/branch_guard.sh" >/dev/null 2>&1
[ $? -eq 0 ] || fail "branch_guard: без проектного файла правило действует" ""
rm -rf "$BG" "$NB"

# --- git.branch-rules: схема и согласованность шаблонов ----------------------
SB=$(mktemp -d); mkdir -p "$SB/.opencode"
[ "$(verdict "$SB" git.branch-rules)" = "fail" ] \
  || fail "git.branch-rules: без файла проба обязана краснеть" "$(detail "$SB" git.branch-rules)"
cp "$SCRIPTS/../template/.opencode/branch-rules.json" "$SB/.opencode/"
[ "$(verdict "$SB" git.branch-rules)" = "ok" ] \
  || fail "git.branch-rules: дефолт каркаса не принят" "$(detail "$SB" git.branch-rules)"
# Дерево feature-* не узнаётся — cleaner молча перестал бы убирать задачи.
python3 - "$SB/.opencode/branch-rules.json" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p, encoding="utf-8"))
d["worktrees"]["task"] = ["other-*"]
json.dump(d, open(p, "w", encoding="utf-8"), ensure_ascii=False)
PY
[ "$(verdict "$SB" git.branch-rules)" = "fail" ] \
  || fail "git.branch-rules: несогласованные шаблоны приняты" "$(detail "$SB" git.branch-rules)"
detail "$SB" git.branch-rules | grep -q 'согласованы' \
  || fail "git.branch-rules: отказ не по причине согласованности" "$(detail "$SB" git.branch-rules)"
# Битая регулярка ключа — тоже красное, а не молчаливое «правил нет».
python3 - "$SB/.opencode/branch-rules.json" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p, encoding="utf-8"))
d["worktrees"]["task"] = ["feature-*", "fix-*"]
d["key"] = "["
json.dump(d, open(p, "w", encoding="utf-8"), ensure_ascii=False)
PY
[ "$(verdict "$SB" git.branch-rules)" = "fail" ] \
  || fail "git.branch-rules: битая регулярка ключа принята" "$(detail "$SB" git.branch-rules)"
rm -rf "$SB"

# --- rm_targets: что команда удаляет ----------------------------------------
rmt() { printf '%s' "$1" | python3 "$SCRIPTS/rm_targets.py" | tr '\n' ' '; }
[ "$(rmt 'rm -rf build dist')" = "build dist " ] \
  || fail "rm_targets: операнды rm разобраны неверно" "$(rmt 'rm -rf build dist')"
[ -z "$(rmt 'echo rm -rf /etc')" ] \
  || fail "rm_targets: упоминание rm принято за удаление" ""
[ "$(rmt 'cd sub && rm data.db')" = "sub/data.db " ] \
  || fail "rm_targets: cd в той же команде не учтён" "$(rmt 'cd sub && rm data.db')"
[ "$(rmt 'rm -- -weird-name')" = "-weird-name " ] \
  || fail "rm_targets: операнд после -- принят за ключ" "$(rmt 'rm -- -weird-name')"

# --- guard-bash: удаление ----------------------------------------------------
# Защита путей смотрела только на запись, и `rm docs/constitution.md` проходил
# насквозь: запрет на правку стоял, а на снос — нет. Отдельно — удаление
# того, чего нет в гите и что не пересобирается: вернуть неоткуда, поэтому
# хук не запрещает, а спрашивает человека. Живой случай: агент одной цепочкой
# `проверил && rm -f` снёс базу с данными заказчика, успев напечатать,
# сколько в ней записей.
RMP=$(mktemp -d)
( cd "$RMP" && git init -q . )
mkdir -p "$RMP/.opencode" "$RMP/docs" "$RMP/node_modules/pkg"
cp "$SCRIPTS/../template/.opencode/protected-paths.txt" "$RMP/.opencode/"
printf 'docs/workflow.md\n' >> "$RMP/.opencode/protected-paths.txt"
printf 'study.db\nnode_modules/\n*.log\n' > "$RMP/.gitignore"
: > "$RMP/docs/workflow.md"; : > "$RMP/.env"; : > "$RMP/.env.example"
: > "$RMP/docs/tracked.md"; : > "$RMP/node_modules/pkg/index.js"; : > "$RMP/run.log"
echo data > "$RMP/study.db"
( cd "$RMP" && git add -A >/dev/null 2>&1 \
  && git -c user.email=t@t -c user.name=t commit -qm init >/dev/null 2>&1 )

gbv() {  # <команда> → OK|BLOCK|ASK
  local out code
  out=$(printf '{"tool_input":{"command":%s},"cwd":"%s"}' \
    "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$RMP" \
    | bash "$SCRIPTS/guard-bash.sh" 2>/dev/null); code=$?
  if [ "$code" -eq 2 ]; then echo BLOCK
  elif printf '%s' "$out" | grep -q '"permissionDecision": *"ask"'; then echo ASK
  else echo OK; fi
}
while IFS=$'\t' read -r want command; do
  [ -z "${want:-}" ] && continue
  got=$(gbv "$command")
  [ "$got" = "$want" ] || fail "guard-bash удаление: ждали $want, вышло $got" "$command"
done <<'CASES'
BLOCK	rm docs/workflow.md
BLOCK	rm -f .env
OK	rm .env.example
OK	rm docs/tracked.md
ASK	rm -f study.db
OK	rm -rf node_modules
OK	rm -f run.log
OK	rm -f нет-такого-файла.db
BLOCK	rm -f study.db && git reset --hard
BLOCK	timeout -k 2 30 git -c color.ui=false reset --hard HEAD
BLOCK	timeout 5 git push --force origin feature/x
CASES

# Вопрос уходит в Claude Code структурой, а не текстом: сломанный JSON
# хук превращает в no-op, и защита остаётся только на бумаге.
printf '{"tool_input":{"command":"rm -f study.db"},"cwd":"%s"}' "$RMP" \
  | bash "$SCRIPTS/guard-bash.sh" 2>/dev/null \
  | python3 -c '
import json, sys
d = json.load(sys.stdin)["hookSpecificOutput"]
assert d["hookEventName"] == "PreToolUse", d
assert d["permissionDecision"] == "ask", d
assert d["permissionDecisionReason"].strip(), d
' || fail "guard-bash: вопрос о невосстановимом удалении отдан не по схеме хука" ""
rm -rf "$RMP"

# --- cycle.specs: конвейер фич объявлен полями, а не именем ------------------
# База конвейер фич не несёт. Проба читает пять полей и обязана краснеть, пока
# хоть одно не объявлено: имя конвейера гейту ничего не говорит, а прежняя
# версия этой пробы запускала наш скрипт по нашей форме и отвергала
# безупречную чужую работу по написанию.

CS=$(mktemp -d)
mkdir -p "$CS/specs" "$CS/.opencode"
printf 'Артефакты фич.\n' > "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "fail" ] \
  || fail "cycle.specs: без полей должна краснеть" "$(cat "$CS/specs/README.md")"

# Четыре из пяти — всё ещё красная: недообъявленный конвейер не проверяем.
{ printf -- '- **Артефакты:** specs/<NNN>/spec.md\n'
  printf -- '- **Готова к коду:** status active\n'
  printf -- '- **Задача → требование:** ссылка [R1]\n'
  printf -- '- **Готовность ставит:** человек\n'; } >> "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "fail" ] \
  || fail "cycle.specs: без «Проверка формы» должна краснеть" "$(cat "$CS/specs/README.md")"

# Проза вместо команды — не ответ: договорённость без исполнимой проверки не
# гейт. Три прогона обкатки завели три формы и ни одной проверки.
CS_FIVE=$(cat "$CS/specs/README.md")
printf '%s\n- **Проверка формы:** держится ревью\n' "$CS_FIVE" > "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "fail" ] \
  || fail "cycle.specs: «держится ревью» принято за проверку" "$(cat "$CS/specs/README.md")"
detail "$CS" cycle.specs | grep -q 'не называет команду' \
  || fail "cycle.specs: проза отвергнута не по той причине" "$(detail "$CS" cycle.specs)"

# И самоссылка не годится: «вызывается из check.sh» без скрипта находила бы
# себя в тексте самого check.sh.
printf '# контракт check.sh\npytest\n' > "$CS/.opencode/check.sh"
printf '%s\n- **Проверка формы:** вызывается из check.sh\n' "$CS_FIVE" > "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "fail" ] \
  || fail "cycle.specs: самоссылка на check.sh принята за проверку" "$(cat "$CS/.opencode/check.sh")"
detail "$CS" cycle.specs | grep -q 'не называет команду' \
  || fail "cycle.specs: самоссылка отвергнута не по той причине" "$(detail "$CS" cycle.specs)"

# Команда названа, но нигде не вызывается — проверка, которую никто не
# запускает, ничего не ловит.
printf '%s\n- **Проверка формы:** `python3 tools/spec_lint.py`\n' "$CS_FIVE" > "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "fail" ] \
  || fail "cycle.specs: невызываемая проверка принята" "$(cat "$CS/.opencode/check.sh")"

printf 'python3 tools/spec_lint.py\npytest\n' > "$CS/.opencode/check.sh"
[ "$(verdict "$CS" cycle.specs)" = "ok" ] \
  || fail "cycle.specs: вызываемая проверка должна закрывать пробу" "$(cat "$CS/.opencode/check.sh")"

# check.sh часто делегирует: требовать имя скрипта именно в нём значит
# краснеть на проекте, который всё сделал правильно через make.
printf 'make check\n' > "$CS/.opencode/check.sh"
printf 'check-specs:\n\tpython3 tools/spec_lint.py\n' > "$CS/Makefile"
printf '%s\n- **Проверка формы:** `make check-specs`\n' "$CS_FIVE" > "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "ok" ] \
  || fail "cycle.specs: цель make не признана проверкой" "$(cat "$CS/Makefile")"

# Чужая форма закрывает пробу так же: проверяется свойство, не наш файл.
{ printf 'Конвейер фич\n\n'
  printf -- '- **Артефакты:** specs/<NNN>-<slug>/spec.md, Spec Kit\n'
  printf -- '- **Готова к коду:** пройден checklists/requirements.md\n'
  printf -- '- **Задача → требование:** [US1] и FR-NNN\n'
  printf -- '- **Готовность ставит:** человек после /speckit-clarify\n'
  printf -- '- **Проверка формы:** `make check-specs`\n'; } > "$CS/specs/README.md"
[ "$(verdict "$CS" cycle.specs)" = "ok" ] \
  || fail "cycle.specs: чужой конвейер отвергнут — проба меряет инструмент" "$(cat "$CS/specs/README.md")"
rm -rf "$CS"

# --- roles: кто делает и кто проверяет объявляет проект ----------------------
# Раньше обе пробы разрешали имена через каталог агентов самого плагина и были
# зелены всегда: описывали базу, а не проект.
RL=$(mktemp -d); mkdir -p "$RL/docs" "$RL/.opencode/agents"
printf '# Цикл\n' > "$RL/docs/workflow.md"
[ "$(verdict "$RL" roles.defined)" = "fail" ] \
  || fail "roles.defined: без раздела «Кто делает» должна краснеть" "$(cat "$RL/docs/workflow.md")"

# Имя без маркера — не ответ: неизвестно, агент это, команда или человек.
printf '## Кто делает\n\n- **Исполнитель:** implementer\n- **Проверяющий:** reviewer\n' \
  >> "$RL/docs/workflow.md"
[ "$(verdict "$RL" roles.defined)" = "fail" ] \
  || fail "roles.defined: имя без маркера принято" "$(cat "$RL/docs/workflow.md")"

# Назван агент, которого нет, — конвейер бы молча не позвал никого.
printf '# Цикл\n\n## Кто делает\n\n- **Исполнитель:** codewriter ← агент\n- **Проверяющий:** reviewer ← агент\n' \
  > "$RL/docs/workflow.md"
[ "$(verdict "$RL" roles.defined)" = "fail" ] \
  || fail "roles.defined: несуществующий агент принят" "$(detail "$RL" roles.defined)"
detail "$RL" roles.defined | grep -q 'такой роли нет' \
  || fail "roles.defined: несуществующий агент отвергнут не по той причине" "$(detail "$RL" roles.defined)"

# Один и тот же и пишет, и проверяет — та самая ошибка, ради которой роли разведены.
printf '# Цикл\n\n## Кто делает\n\n- **Исполнитель:** reviewer ← агент\n- **Проверяющий:** reviewer ← агент\n' \
  > "$RL/docs/workflow.md"
detail "$RL" roles.defined | grep -q 'одно и то же' \
  || fail "roles.defined: исполнитель и проверяющий совпали, проба молчит" "$(detail "$RL" roles.defined)"

# Роли базы: обе пробы закрываются.
printf '# Цикл\n\n## Кто делает\n\n- **Исполнитель:** implementer ← агент\n- **Проверяющий:** reviewer ← агент\n' \
  > "$RL/docs/workflow.md"
[ "$(verdict "$RL" roles.defined)" = "ok" ] && [ "$(verdict "$RL" roles.split)" = "ok" ] \
  || fail "roles: роли базы должны закрывать обе пробы" "$(detail "$RL" roles.split)"

# Проект переопределил проверяющего и дал ему правку — вот это и надо ловить.
printf -- '---\nname: reviewer\ntools: Read, Grep, Edit\n---\nтело\n' > "$RL/.opencode/agents/reviewer.md"
detail "$RL" roles.split | grep -q 'умеет править' \
  || fail "roles.split: проверяющий с правкой пропущен" "$(detail "$RL" roles.split)"
rm -f "$RL/.opencode/agents/reviewer.md"

# Проверяет человек — честный режим, машине сказать нечего.
printf '# Цикл\n\n## Кто делает\n\n- **Исполнитель:** implementer ← агент\n- **Проверяющий:** тимлид ← человек\n' \
  > "$RL/docs/workflow.md"
[ "$(verdict "$RL" roles.split)" = "ok" ] \
  || fail "roles.split: человеческое ревью объявлено провалом" "$(detail "$RL" roles.split)"
detail "$RL" roles.split | grep -q 'машинной гарантии нет' \
  || fail "roles.split: честный режим закрыт молча, без оговорки" "$(detail "$RL" roles.split)"
rm -rf "$RL"

# --- конституция ищется, а не задаётся адресом -------------------------------
# Spec Kit держит её в .specify/memory/. Проба на наш путь красит проект,
# который всё сделал правильно, просто другим инструментом.
CP=$(mktemp -d)
mkdir -p "$CP/.specify/memory"
printf '# Конституция\n\n## Core Principles\n\n### I. Раз\nТело. Исполнение: машинно\n' \
  > "$CP/.specify/memory/constitution.md"
[ "$(verdict "$CP" const.exists)" = "ok" ] \
  || fail "const.exists: конституция в .specify/memory не найдена" "$(cd "$CP" && python3 "$SCRIPTS/setup_state.py" --json | head -c 400)"
rm -rf "$CP"

# --- gate-check: гейт хода, остановка ради вопроса, исполнитель -------------
GT=$(mktemp -d); mkdir -p "$GT/.opencode"
printf '#!/usr/bin/env bash\necho КРАСНО\nexit 1\n' > "$GT/.opencode/check.sh"; chmod +x "$GT/.opencode/check.sh"
gate() {  # <событие> <agent_type> <последнее сообщение> → "код|stdout"
  local out code
  out=$(python3 -c 'import json,sys;print(json.dumps({"hook_event_name":sys.argv[1],"agent_type":sys.argv[2],"last_assistant_message":sys.argv[3],"cwd":sys.argv[4]}))' \
    "$1" "$2" "$3" "$GT" | bash "$SCRIPTS/gate-check.sh" 2>/dev/null); code=$?
  printf '%s|%s' "$code" "$out"
}
[ "$(gate Stop '' 'Готово, всё сделал.')" = "2|" ] \
  || fail "gate-check: доклад при красной проверке отпущен" "$(gate Stop '' 'Готово, всё сделал.')"
# Остановка ради вопроса отпускается, но человек видит красноту — проверяем
# именно предупреждение, а не только код: код 0 дал бы и сломанный запуск.
gate Stop '' 'Сделал схему. Какой тип взять для id — **uuid или bigint?**' \
  | grep -q '^0|.*systemMessage.*check.sh красный' \
  || fail "gate-check: вопрос при красной проверке не отпущен с предупреждением" \
          "$(gate Stop '' 'Какой тип взять?')"
# Вопрос в середине, а в конце доклад — это доклад.
[ "$(gate Stop '' 'Взять uuid? Взял uuid. Готово.' | cut -d'|' -f1)" = "2" ] \
  || fail "gate-check: вопрос не в конце принят за остановку ради вопроса" ""
# Исполнитель держится гейтом и на SubagentStop; остальные роли — нет.
[ "$(gate SubagentStop muagba-base:implementer 'Готово.' | cut -d'|' -f1)" = "2" ] \
  || fail "gate-check: исполнитель ушёл с красной проверкой" ""
[ "$(gate SubagentStop implementer 'Готово.' | cut -d'|' -f1)" = "2" ] \
  || fail "gate-check: проектный implementer не держится гейтом" ""
# implementer-deep — тот же исполнитель на другой модели (ADR-0020).
[ "$(gate SubagentStop muagba-base:implementer-deep 'Готово.' | cut -d'|' -f1)" = "2" ] \
  || fail "gate-check: implementer-deep ушёл с красной проверкой" ""
# implementer-light — тот же исполнитель на Haiku: сдаёт код, держится гейтом.
[ "$(gate SubagentStop muagba-base:implementer-light 'Готово.' | cut -d'|' -f1)" = "2" ] \
  || fail "gate-check: implementer-light ушёл с красной проверкой" ""
[ "$(gate SubagentStop muagba-base:reviewer 'Нельзя сливать.' | cut -d'|' -f1)" = "0" ] \
  || fail "gate-check: проверяющего держит гейт кода" ""
# Служебные вызовы Claude Code приходят с пустым agent_type — у narta это 151
# из 190 SubagentStop. Гонять на них check.sh значит платить проверкой за
# каждый вызов классификатора.
[ "$(gate SubagentStop '' 'x' | cut -d'|' -f1)" = "0" ] \
  || fail "gate-check: служебный вызов с пустым agent_type держит гейт" ""
printf '#!/usr/bin/env bash\nexit 0\n' > "$GT/.opencode/check.sh"
[ "$(gate Stop '' 'Готово.')" = "0|" ] || fail "gate-check: зелёная проверка держит ход" ""
rm -rf "$GT"

# Роль проекта держится по свойству, а не по имени: у narta implementer-high
# сдавала задачи без гейта с этапа 1.4. Сдаёт код — в её дереве есть то, чего
# нет в дереве сессии; сессия — последний cwd её стенограммы.
GS=$(mktemp -d); git -C "$GS" init -q -b main
mkdir -p "$GS/.opencode"; printf '#!/usr/bin/env bash\necho КРАСНО\nexit 1\n' > "$GS/.opencode/check.sh"
chmod +x "$GS/.opencode/check.sh"
git -C "$GS" add -A; git -C "$GS" -c user.name=t -c user.email=t@t commit -qm init
git -C "$GS" worktree add -q "$GS/wt" -b t1 2>/dev/null
printf '{"cwd":"%s"}\n' "$GS" > "$GS/.git/s.jsonl"
sgate() {  # <agent_type> <cwd> → код гейта SubagentStop
  python3 -c 'import json,sys;print(json.dumps({"hook_event_name":"SubagentStop","agent_type":sys.argv[1],"last_assistant_message":"Готово.","cwd":sys.argv[2],"transcript_path":sys.argv[3]}))' \
    "$1" "$2" "$GS/.git/s.jsonl" | CLAUDE_PROJECT_DIR="$GS" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1; echo $?
}
[ "$(sgate implementer-high "$GS/wt")" = 0 ] \
  || fail "gate-check: роль проекта с чистым деревом держится гейтом" ""
echo x > "$GS/wt/x.txt"
[ "$(sgate implementer-high "$GS/wt")" = 2 ] \
  || fail "gate-check: роль проекта с правками в своём дереве ушла без гейта" ""
git -C "$GS/wt" add -A; git -C "$GS/wt" -c user.name=t -c user.email=t@t commit -qm x
[ "$(sgate implementer-high "$GS/wt")" = 2 ] \
  || fail "gate-check: роль проекта с новым коммитом ушла без гейта" ""
# В дереве самой сессии — не держим: правки проверит гейт хода сессии.
echo y > "$GS/y.txt"
[ "$(sgate implementer-high "$GS")" = 0 ] \
  || fail "gate-check: сабагент в дереве сессии держится за чужие правки" ""
# Сессия ушла в то же дерево — сабагент не сдаёт ничего сверх неё.
printf '{"cwd":"%s"}\n' "$GS" "$GS/wt" > "$GS/.git/s.jsonl"
[ "$(sgate implementer-high "$GS/wt")" = 0 ] \
  || fail "gate-check: дерево сессии взято не из последнего cwd стенограммы" ""
rm -rf "$GS"

# --- gate_key: отпечаток есть, когда .opencode/logs в .gitignore --------------
# Каркас держит .opencode/logs/ в .gitignore. git 2.53 на `:(exclude)` такого
# пути отвечал кодом 1, отпечаток пропадал, и гейт narta на 0.22.0 гонял
# проверку на каждом ходе. Тест выше этого не видел: в его проекте
# .gitignore нет.
GI=$(mktemp -d); git -C "$GI" init -q; mkdir -p "$GI/.opencode/logs"
printf '.opencode/logs/\n' > "$GI/.gitignore"; echo x > "$GI/.opencode/logs/a"; echo y > "$GI/f"
git -C "$GI" add -A; git -C "$GI" -c user.name=t -c user.email=t@t commit -qm init
K1=$(python3 "$SCRIPTS/gate_key.py" key "$GI")
[ -n "$K1" ] || fail "gate_key: нет отпечатка при .opencode/logs в .gitignore" ""
echo z >> "$GI/.opencode/logs/a"
[ "$(python3 "$SCRIPTS/gate_key.py" key "$GI")" = "$K1" ] || fail "gate_key: журнал меняет отпечаток" ""
[ "$(python3 "$SCRIPTS/gate_key.py" head "$GI")" = "$K1" ] || fail "gate_key: head не совпал с key на чистом дереве" ""
rm -rf "$GI"

# --- gate-check: MUAGBA_GATE_STOP=commit — ход проверяется по сдвигу HEAD --
# У narta 26.10 человек правил код по шагам, и каждый ход координатора гонял
# быструю часть по ~500 с. В режиме commit правка без коммита — середина
# работы; проверяется сдвинувшийся HEAD, красный — до зелёного.
GM=$(mktemp -d); GMO=$(mktemp -d); mkdir -p "$GM/.opencode/logs"; git -C "$GM" init -q
printf '.opencode/logs/\n' > "$GM/.gitignore"
cat > "$GM/.opencode/check.sh" <<SH
#!/usr/bin/env bash
echo run >> "$GMO/count"
[ -f bad.txt ] && exit 1
exit 0
SH
chmod +x "$GM/.opencode/check.sh"; echo a > "$GM/f.txt"
gmc() { git -C "$GM" add -A; git -C "$GM" -c user.name=t -c user.email=t@t commit -qm "$1"; }
gmc init
gm() {  # <событие> → код гейта в режиме commit
  printf '{"hook_event_name":"%s","agent_type":"muagba-base:implementer","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' "$1" "$GM" \
    | env CLAUDE_PROJECT_DIR="$GM" MUAGBA_GATE_STOP=commit bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1; echo $?
}
gmr() { wc -l < "$GMO/count" | tr -d ' '; }
gm Stop >/dev/null; [ "$(gmr)" = 1 ] || fail "gate commit: первый ход не проверен" "$(gmr)"
echo b > "$GM/f.txt"
gm Stop >/dev/null; [ "$(gmr)" = 1 ] || fail "gate commit: правка без коммита проверена" "$(gmr)"
grep -q '"decision": "skipped_midtask"' "$GM/.opencode/logs/agents.jsonl" \
  || fail "gate commit: пропуск середины работы не записан" "$(tail -2 "$GM/.opencode/logs/agents.jsonl")"
K=$(python3 "$SCRIPTS/gate_key.py" key "$GM")
grep -q "^$K " "$(git -C "$GM" rev-parse --path-format=absolute --git-common-dir)/muagba-gate-green" \
  && fail "gate commit: непроверенное дерево попало в зелёные" ""
gmc step
gm Stop >/dev/null; [ "$(gmr)" = 2 ] || fail "gate commit: коммит не проверен" "$(gmr)"
gm Stop >/dev/null; [ "$(gmr)" = 2 ] || fail "gate commit: тот же HEAD проверен снова" "$(gmr)"
touch "$GM/bad.txt"; gmc red
[ "$(gm Stop)" = 2 ] || fail "gate commit: красный HEAD не удержан" ""
# Тот же красный HEAD без правок — прошлый итог без прогона, но ход держит.
[ "$(gm Stop)" = 2 ] || fail "gate commit: красный HEAD отпущен повтором" ""
[ "$(gmr)" = 3 ] || fail "gate commit: красное неизменное дерево прогнано заново" "$(gmr)"
grep -q '"decision": "cached_red"' "$GM/.opencode/logs/agents.jsonl" \
  || fail "gate commit: повтор красного не записан в журнал" "$(tail -2 "$GM/.opencode/logs/agents.jsonl")"
# Окружение отпечаток не видит: прошлое красное живёт MUAGBA_GATE_RED_TTL.
MUAGBA_GATE_RED_TTL=0 gm Stop >/dev/null
[ "$(gmr)" = 4 ] || fail "gate commit: красное после MUAGBA_GATE_RED_TTL не перепроверено" "$(gmr)"
rm "$GM/bad.txt"
# Починка вернула уже зелёное дерево — пропуск по отпечатку, без прогона.
[ "$(gm Stop)" = 0 ] || fail "gate commit: починка без коммита после красного не отпущена" ""
[ "$(gmr)" = 4 ] || fail "gate commit: зелёное дерево после красного проверено заново" "$(gmr)"
echo c > "$GM/f.txt"
[ "$(gm SubagentStop)" = 0 ] && [ "$(gmr)" = 5 ] || fail "gate commit: SubagentStop перестал проверять правку" "$(gmr)"
rm -rf "$GM" "$GMO"

# --- gate-check: уже проверенное зелёным не проверяется заново -------------
# У narta за этап 1.4 гейт гонял check.sh 131 раз (651 мин), 130 зелёных, и в
# сотне ходов код перед этим не менялся. Счётчик прогонов — вне дерева.
GC=$(mktemp -d); GO=$(mktemp -d); mkdir -p "$GC/.opencode/logs"; git -C "$GC" init -q
cat > "$GC/.opencode/check.sh" <<SH
#!/usr/bin/env bash
echo run >> "$GO/count"
[ -f bad.txt ] && exit 1
# «Форматтер»: чинит файл и выходит зелёным.
grep -q unformatted f.txt 2>/dev/null && echo formatted > f.txt
exit 0
SH
chmod +x "$GC/.opencode/check.sh"; echo a > "$GC/f.txt"
git -C "$GC" add -A; git -C "$GC" -c user.name=t -c user.email=t@t commit -qm init
gc() {  # [env] → код гейта Stop в дереве GC
  printf '{"hook_event_name":"Stop","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' "$GC" \
    | env CLAUDE_PROJECT_DIR="$GC" "$@" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1; echo $?
}
runs() { wc -l < "$GO/count" | tr -d ' '; }
gc >/dev/null; [ "$(runs)" = 1 ] || fail "gate-check: первый ход не проверен" "$(runs)"
gc >/dev/null; [ "$(runs)" = 1 ] || fail "gate-check: неизменное дерево проверено заново" "$(runs)"
grep -q '"decision": "cached"' "$GC/.opencode/logs/agents.jsonl" \
  || fail "gate-check: пропуск по отпечатку не записан в журнал" "$(cat "$GC/.opencode/logs/agents.jsonl")"
# Журнал в .opencode/logs/ не в .gitignore этого проекта — и всё равно не
# меняет отпечаток; а сам отпечаток в рабочее дерево не ложится.
[ -z "$(git -C "$GC" status --porcelain -- . ':(exclude).opencode/logs')" ] \
  || fail "gate-check: отпечаток лёг в рабочее дерево" "$(git -C "$GC" status --porcelain)"
echo b > "$GC/f.txt"; gc >/dev/null
[ "$(runs)" = 2 ] || fail "gate-check: правка отслеживаемого файла не проверена" "$(runs)"
echo n > "$GC/new.txt"; gc >/dev/null
[ "$(runs)" = 3 ] || fail "gate-check: новый файл не проверен" "$(runs)"
echo n2 > "$GC/new.txt"; gc >/dev/null
[ "$(runs)" = 4 ] || fail "gate-check: правка неотслеживаемого файла не проверена" "$(runs)"
gc MUAGBA_GATE_ALWAYS=1 >/dev/null
[ "$(runs)" = 5 ] || fail "gate-check: MUAGBA_GATE_ALWAYS не заставил проверить" "$(runs)"
# Отпечаток — содержимое дерева: вернулись к дереву, уже проверенному
# зелёным, — оно не проверяется заново, красный в промежутке не важен.
touch "$GC/bad.txt"; [ "$(gc)" = 2 ] || fail "gate-check: красный отпущен" ""
rm "$GC/bad.txt"; gc >/dev/null
[ "$(runs)" = 6 ] || fail "gate-check: зелёное дерево после красного проверено заново" "$(runs)"
# Коммит без правок — то же дерево: у narta на спеке 022 это 22 прогона.
git -C "$GC" add -A; git -C "$GC" -c user.name=t -c user.email=t@t commit -qm same; gc >/dev/null
[ "$(runs)" = 6 ] || fail "gate-check: коммит без правок проверен заново" "$(runs)"
# Предел, названный в описании: изменение вне git отпечаток не видит.
touch "$GO/outside"; gc >/dev/null
[ "$(runs)" = 6 ] || fail "gate-check: изменение вне дерева вдруг заметно — описание врёт" "$(runs)"
# Проверка, сама поправившая дерево, исходное состояние зелёным не отмечает:
# она прошла на том, что починила. Агент откатил починку — проверять заново.
echo unformatted > "$GC/f.txt"; gc >/dev/null
[ "$(cat "$GC/f.txt")" = formatted ] || fail "gate-check: тестовый форматтер не сработал" ""
echo unformatted > "$GC/f.txt"; gc >/dev/null
[ "$(runs)" = 8 ] || fail "gate-check: состояние до починки проверкой принято за проверенное" "$(runs)"
# Зелёный прогон — в журнал с длительностью: статистику не восстанавливать
# из стенограмм (у narta сборщик насчитал 30 красных вместо 14).
python3 - "$GC/.opencode/logs/agents.jsonl" <<'PY' || fail "gate-check: зелёный прогон не записан с duration_ms" "$(tail -3 "$GC/.opencode/logs/agents.jsonl")"
import json, sys
recs = [json.loads(l) for l in open(sys.argv[1]) if '"gate"' in l]
p = [r for r in recs if r.get("decision") == "pass"]
assert p and all(r.get("duration_ms", "").isdigit() for r in p), recs
b = [r for r in recs if r.get("decision") == "block"]
assert b and all(r.get("duration_ms", "").isdigit() for r in b), recs
PY
# Проверка знает, кто её вызвал, и отпечаток у каждого события свой:
# быстрое зелёное хода координатора не засчитывается сдаче исполнителя.
rm -f "$GC/f.txt.bak"; cat > "$GC/.opencode/check.sh" <<SH
#!/usr/bin/env bash
echo run >> "$GO/count"
echo "\${MUAGBA_GATE_EVENT:-нет}" >> "$GO/events"
exit 0
SH
git -C "$GC" add -A; git -C "$GC" -c user.name=t -c user.email=t@t commit -qm c2
gc >/dev/null; gc >/dev/null
[ "$(tail -1 "$GO/events")" = Stop ] || fail "gate-check: проверка не знает, что её вызвал ход" "$(cat "$GO/events")"
[ "$(wc -l < "$GO/events" | tr -d ' ')" = 1 ] || fail "gate-check: ход координатора на том же дереве проверен дважды" "$(cat "$GO/events")"
printf '{"hook_event_name":"SubagentStop","agent_type":"implementer","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' "$GC" \
  | CLAUDE_PROJECT_DIR="$GC" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1
[ "$(tail -1 "$GO/events")" = SubagentStop ] \
  || fail "gate-check: сдача исполнителя засчитана по зелёному ходу координатора" "$(cat "$GO/events")"
# А зелёное исполнителя ходу координатора засчитывается: часть Stop не шире.
echo s > "$GC/s.txt"
printf '{"hook_event_name":"SubagentStop","agent_type":"implementer","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' "$GC" \
  | CLAUDE_PROJECT_DIR="$GC" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1
N=$(wc -l < "$GO/events" | tr -d ' '); gc >/dev/null
[ "$(wc -l < "$GO/events" | tr -d ' ')" = "$N" ] \
  || fail "gate-check: ход координатора перепроверил зелёное исполнителя" "$(cat "$GO/events")"

# Зелёное одного рабочего дерева засчитывается другому: ff-слияние в
# дерево координатора приносит дерево, проверенное гейтом исполнителя.
git -C "$GC" add -A; git -C "$GC" -c user.name=t -c user.email=t@t commit -qm c3
git -C "$GC" worktree add -q "$GO/wt" -b task 2>/dev/null
echo w > "$GO/wt/w.txt"; git -C "$GO/wt" add -A; git -C "$GO/wt" -c user.name=t -c user.email=t@t commit -qm w
sub() {  # <cwd> [json-хвост] → код гейта SubagentStop
  printf '{"hook_event_name":"SubagentStop","agent_type":"implementer","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"%s}' "$1" "${2:-}" \
    | CLAUDE_PROJECT_DIR="$GC" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1; echo $?
}
N=$(runs); sub "$GO/wt" >/dev/null
[ "$(runs)" = $((N + 1)) ] || fail "gate-check: сдача в рабочем дереве не проверена" "$(runs)"
git -C "$GC" merge -q --ff-only task; gc >/dev/null
[ "$(runs)" = $((N + 1)) ] || fail "gate-check: ff-слияние проверенного дерева проверено заново" "$(runs)"

# Проверка получает пути, изменённые с последнего зелёного этого дерева.
cat > "$GC/.opencode/check.sh" <<SH
#!/usr/bin/env bash
echo run >> "$GO/count"
{ echo "base=\${MUAGBA_GATE_BASE:-нет}"; cat "\${MUAGBA_GATE_CHANGED:-/dev/null}"; } > "$GO/changed"
exit 0
SH
gc >/dev/null
grep -qx 'base=[0-9a-f]*' "$GO/changed" && grep -qx '.opencode/check.sh' "$GO/changed" \
  || fail "gate-check: проверке не переданы изменения с последнего зелёного" "$(cat "$GO/changed")"
echo z > "$GC/z.txt"; gc >/dev/null
[ "$(sed 1d "$GO/changed")" = z.txt ] \
  || fail "gate-check: изменения считаны не от последнего зелёного дерева" "$(cat "$GO/changed")"
# Первое зелёное в новом рабочем дереве — базы нет, проект решает сам.
git -C "$GC" add -A; git -C "$GC" -c user.name=t -c user.email=t@t commit -qm c4
git -C "$GC" worktree add -q "$GO/wt2" -b t2 2>/dev/null; echo q > "$GO/wt2/q.txt"; sub "$GO/wt2" >/dev/null
[ "$(head -1 "$GO/changed")" = "base=нет" ] \
  || fail "gate-check: база взята из чужого рабочего дерева" "$(cat "$GO/changed")"
# Новое дерево от головы, зелёной для события, — база HEAD: исполнитель
# начинает с ветки, уже проверенной, и проект видит только свою правку.
git -C "$GO/wt2" add -A; git -C "$GO/wt2" -c user.name=t -c user.email=t@t commit -qm q
git -C "$GC" worktree add -q "$GO/wt3" t2 --detach 2>/dev/null; echo r > "$GO/wt3/r.txt"; sub "$GO/wt3" >/dev/null
grep -qx 'base=[0-9a-f]*' "$GO/changed" && [ "$(sed 1d "$GO/changed")" = r.txt ] \
  || fail "gate-check: новое дерево от зелёного HEAD не получило базу HEAD" "$(cat "$GO/changed")"
# Коммит координатора поверх зелёного дерева исполнителя: HEAD не зелёный,
# база — ближайший зелёный предок, в списке — путь коммита и своя правка.
git -C "$GO/wt3" add -A; git -C "$GO/wt3" -c user.name=t -c user.email=t@t commit -qm r
echo j > "$GO/wt3/journal.md"; git -C "$GO/wt3" add -A; git -C "$GO/wt3" -c user.name=t -c user.email=t@t commit -qm journal
G1=$(git -C "$GO/wt3" rev-parse HEAD)
git -C "$GC" worktree add -q "$GO/wt4" "$G1" --detach 2>/dev/null; echo m > "$GO/wt4/mine.txt"; sub "$GO/wt4" >/dev/null
grep -qx 'base=[0-9a-f]*' "$GO/changed" && [ "$(sed 1d "$GO/changed" | sort | tr '\n' ' ')" = "journal.md mine.txt " ] \
  || fail "gate-check: база нового дерева не найдена у зелёного предка HEAD" "$(cat "$GO/changed")"

# --- gate-check: база — проверенное дерево с наименьшим списком путей ------
# Слияние PR делает хостинг, и в зелёные гейта оно не попадает. Ветка от
# develop и develop, влитый в ветку, иначе отдавали проверке весь чужой код
# как «изменённое»: у narta 06.11 сессия, писавшая спеку, получала 155–286
# путей и замеры вёрстки по 12 минут.
GV=$(mktemp -d); GVO=$(mktemp -d); mkdir -p "$GV/.opencode/logs"; git -C "$GV" init -q
printf '.opencode/logs/\n' > "$GV/.gitignore"
cat > "$GV/.opencode/check.sh" <<SH
#!/usr/bin/env bash
echo run >> "$GVO/count"
{ echo "base=\${MUAGBA_GATE_BASE:-нет}"; cat "\${MUAGBA_GATE_CHANGED:-/dev/null}"; } > "$GVO/changed"
[ -f bad.txt ] && exit 1
exit 0
SH
chmod +x "$GV/.opencode/check.sh"
gvc() { git -C "$GV" add -A; git -C "$GV" -c user.name=t -c user.email=t@t commit -qm "$1"; }
gv() {  # [env…] → код гейта Stop
  printf '{"hook_event_name":"Stop","last_assistant_message":"%s","cwd":"%s","session_id":"s"}' "${MSG:-Готово.}" "$GV" \
    | env CLAUDE_PROJECT_DIR="$GV" "$@" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1; echo $?
}
gvr() { wc -l < "$GVO/count" | tr -d ' '; }
echo a > "$GV/a.txt"; gvc init; gv >/dev/null          # зелёное A — последнее этого дерева
# develop ушёл вперёд чужим кодом (слито хостингом, гейт его не видел)
for i in 1 2 3; do echo "$i" > "$GV/code$i.py"; done; gvc pr
git -C "$GV" update-ref refs/remotes/origin/develop HEAD
echo d > "$GV/spec.md"; gv MUAGBA_GATE_VERIFIED=origin/develop >/dev/null
[ "$(sed 1d "$GVO/changed")" = spec.md ] \
  || fail "gate-check: в изменённое ушёл код, проверенный вне гейта" "$(cat "$GVO/changed")"
# По умолчанию — origin/HEAD
git -C "$GV" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop
echo e >> "$GV/spec.md"; rm -f "$GV/.git/muagba-gate-last"; gv >/dev/null
[ "$(sed 1d "$GVO/changed")" = spec.md ] \
  || fail "gate-check: origin/HEAD не взят проверенным по умолчанию" "$(cat "$GVO/changed")"
# Без проверенных веток и без зелёного — базы нет, как раньше.
git -C "$GV" update-ref -d refs/remotes/origin/HEAD; git -C "$GV" update-ref -d refs/remotes/origin/develop
echo f >> "$GV/spec.md"; rm -f "$GV/.git/muagba-gate-last" "$GV/.git/muagba-gate-green"; gv >/dev/null
[ "$(head -1 "$GVO/changed")" = "base=нет" ] \
  || fail "gate-check: база найдена без зелёного и проверенных веток" "$(cat "$GVO/changed")"

# --- gate-check: красное неизменное дерево не прогоняется снова ------------
# У narta 44 повтора той же ошибки; у doc-service — 6 прогонов на ответы в
# обсуждении спеки. Ход держится прошлым итогом, вопрос отпускается.
touch "$GV/bad.txt"; N=$(gvr)
[ "$(gv)" = 2 ] && [ "$(gvr)" = $((N + 1)) ] || fail "gate-check: красное не прогнано" "$(gvr)"
[ "$(gv)" = 2 ] && [ "$(gvr)" = $((N + 1)) ] || fail "gate-check: красное неизменное дерево прогнано заново или отпущено" "$(gvr)"
[ "$(MSG='Взять uuid?' gv)" = 0 ] && [ "$(gvr)" = $((N + 1)) ] \
  || fail "gate-check: вопрос при прошлом красном не отпущен без прогона" "$(gvr)"
echo g > "$GV/g.txt"
[ "$(gv)" = 2 ] && [ "$(gvr)" = $((N + 2)) ] || fail "gate-check: правка после красного не проверена" "$(gvr)"
[ "$(gv MUAGBA_GATE_ALWAYS=1)" = 2 ] && [ "$(gvr)" = $((N + 3)) ] \
  || fail "gate-check: MUAGBA_GATE_ALWAYS не перепроверил красное" "$(gvr)"
rm "$GV/bad.txt"; [ "$(gv)" = 0 ] || fail "gate-check: починка после красного не отпущена" ""
[ ! -f "$GV/.git/muagba-gate-red" ] || fail "gate-check: красное не снято зелёным" ""
rm -rf "$GV" "$GVO"

# Остановка «жду свой фоновый прогон» — не сдача: гейт её не держит и
# ничего не гоняет. Своё — id задачи есть в стенограмме агента; чужая
# задача (сосед, координатор) сдачу не освобождает.
printf '#!/usr/bin/env bash\necho run >> "%s/count"\nexit 1\n' "$GO" > "$GO/wt/.opencode/check.sh"
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
printf '{"type":"user","timestamp":"%s","message":{"content":"Command running in background with ID: bmine01."}}\n' "$NOW" > "$GO/agent.jsonl"
printf '{"type":"user","timestamp":"2020-01-01T00:00:00.000Z","message":{"content":"Command running in background with ID: bdev042."}}\n' >> "$GO/agent.jsonl"
printf '{"type":"user","message":{"content":"Command running in background with ID: bnots77."}}\n' >> "$GO/agent.jsonl"
BG=',"agent_id":"a1","agent_transcript_path":"'"$GO/agent.jsonl"'","background_tasks":[{"id":"a1","type":"subagent","status":"running"},{"id":"%s","type":"shell","status":"%s"}]'
N=$(runs)
[ "$(sub "$GO/wt" "$(printf "$BG" bmine01 running)")" = 0 ] && [ "$(runs)" = "$N" ] \
  || fail "gate-check: остановка с живым своим фоновым прогоном держится гейтом" "$(runs)"
grep -q '"decision": "deferred"' "$GC/.opencode/logs/agents.jsonl" \
  || fail "gate-check: отложенный гейт не записан в журнал" ""
[ "$(sub "$GO/wt" "$(printf "$BG" bother9 running)")" = 2 ] \
  || fail "gate-check: чужая фоновая задача отпустила сдачу исполнителя" ""
[ "$(sub "$GO/wt" "$(printf "$BG" bmine01 completed)")" = 2 ] \
  || fail "gate-check: завершённая фоновая задача отпустила сдачу" ""
# Задача старше отсечки — dev-сервер или сторож, а не прогон: по ней не ждём.
[ "$(sub "$GO/wt" "$(printf "$BG" bdev042 running)")" = 2 ] \
  || fail "gate-check: бесконечная фоновая задача отпустила сдачу" ""
[ "$(sub "$GO/wt" "$(printf "$BG" bnots77 running)")" = 2 ] \
  || fail "gate-check: задача с неизвестным временем запуска отпустила сдачу" ""
# Stop: своё — только shell-задачи с номером в стенограмме сессии. Фоновый
# сабагент и shell, оставленный сабагентом, ход координатора не освобождают.
printf '{"type":"user","timestamp":"%s","message":{"content":"Command running in background with ID: bcoord1."}}\n' "$NOW" > "$GO/main.jsonl"
stop() {  # <задачи json> → код гейта Stop
  printf '{"hook_event_name":"Stop","last_assistant_message":"Готово.","cwd":"%s","session_id":"s","transcript_path":"%s","background_tasks":%s}' "$GO/wt" "$GO/main.jsonl" "$1" \
    | CLAUDE_PROJECT_DIR="$GC" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1; echo $?
}
[ "$(stop '[{"id":"a9","type":"subagent","status":"running"}]')" = 2 ] \
  || fail "gate-check: фоновый сабагент отпустил ход координатора без гейта" ""
[ "$(stop '[{"id":"bmine01","type":"shell","status":"running"}]')" = 2 ] \
  || fail "gate-check: shell сабагента отпустил ход координатора без гейта" ""
N=$(runs)
[ "$(stop '[{"id":"bcoord1","type":"shell","status":"running"}]')" = 0 ] && [ "$(runs)" = "$N" ] \
  || fail "gate-check: ход координатора со своим фоновым прогоном держится гейтом" "$(runs)"
rm -rf "$GC" "$GO"

# --- gate-check: проверка, не уложившаяся во время ------------------------
# Хук, оборванный Claude Code по тайм-ауту, агента молча отпускает: у narta
# check.sh шёл 13–17 мин при тайм-ауте 600 с, и гейт исполнителя не работал.
# Гейт отсекает сам, раньше хука, и говорит об этом человеку.
GS=$(mktemp -d); GSO=$(mktemp -d); mkdir -p "$GS/.opencode/logs"
printf '#!/usr/bin/env bash\nsleep 3\ntouch "%s/finished"\nexit 1\n' "$GSO" > "$GS/.opencode/check.sh"; chmod +x "$GS/.opencode/check.sh"
OUT=$(printf '{"hook_event_name":"Stop","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' "$GS" \
  | CLAUDE_PROJECT_DIR="$GS" MUAGBA_GATE_TIMEOUT=1 bash "$SCRIPTS/gate-check.sh" 2>/dev/null); CODE=$?
[ "$CODE" = 0 ] || fail "gate-check: проверка сверх времени держит ход" "код $CODE"
printf '%s' "$OUT" | grep -q 'systemMessage.*не уложился в 1 с' \
  || fail "gate-check: превышение времени прошло молча" "$OUT"
grep -q '"decision": "timeout"' "$GS/.opencode/logs/agents.jsonl" \
  || fail "gate-check: превышение времени не записано в журнал" "$(cat "$GS/.opencode/logs/agents.jsonl")"
sleep 4
[ -e "$GSO/finished" ] && fail "gate-check: проверка сверх времени не убита — работает дальше" ""
rm -rf "$GS" "$GSO"

# --- каркас check.sh: короткий набор по изменениям от гейта ----------------
# Правились только docs/ и specs/ — цель check-docs, если проект её завёл;
# иначе — быстрая часть, как обычно. Без сведений от гейта — тоже как обычно.
TC=$(mktemp -d); mkdir -p "$TC/.opencode"
cp "$SCRIPTS/../tests/fixtures/checks/legacy-check.sh" "$TC/.opencode/check.sh"
printf 'import sys\n' > "$TC/.opencode/check-frames.py"
printf 'check-docs:\n\t@echo DOCS\ncheck-quick:\n\t@echo QUICK\ncheck:\n\t@echo FULL\n' > "$TC/Makefile"
tcheck() {  # <изменённые пути через пробел или «-»> [событие] → последняя строка
  local ch=""
  if [ "$1" != - ]; then ch="$TC/changed"; printf '%s\n' $1 > "$ch"; fi
  (cd "$TC" && env ${2:+MUAGBA_GATE_EVENT=$2} ${ch:+MUAGBA_GATE_CHANGED=$ch} bash .opencode/check.sh 2>&1 | tail -1)
}
[ "$(tcheck 'docs/a.md specs/1/tasks.md' Stop)" = DOCS ] || fail "каркас check.sh: правка только документов не пошла коротким набором" "$(tcheck 'docs/a.md' Stop)"
[ "$(tcheck 'docs/a.md src/x.py' Stop)" = QUICK ] || fail "каркас check.sh: правка кода прошла коротким набором" ""
[ "$(tcheck - Stop)" = QUICK ] || fail "каркас check.sh: без сведений гейта не быстрая часть" ""
[ "$(tcheck 'docs/a.md')" = FULL ] || fail "каркас check.sh: полная проверка ушла в короткий набор" ""
printf 'check-quick:\n\t@echo QUICK\ncheck:\n\t@echo FULL\n' > "$TC/Makefile"
[ "$(tcheck 'docs/a.md' SubagentStop)" = QUICK ] || fail "каркас check.sh: без цели check-docs проверка документов снята" ""
rm -rf "$TC"

# --- журнал: ходы, красный гейт, запреты хуков ------------------------------
# Пишется только в проект, который завёл .opencode/logs/; текста команды в нём
# нет — только класс и шаблон пути.
LG=$(mktemp -d); mkdir -p "$LG/.opencode"; git -C "$LG" init -q
printf '.env\n' > "$LG/.opencode/protected-paths.txt"
printf '#!/usr/bin/env bash\necho "==> lint"\necho "==> tests"\necho "E   assert 1 == 2"\nexit 1\n' > "$LG/.opencode/check.sh"
chmod +x "$LG/.opencode/check.sh"
hook() {  # <скрипт> <json> — хук в проекте LG
  printf '%s' "$2" | CLAUDE_PROJECT_DIR="$LG" MUAGBA_GATE_RED_TTL=0 bash "$SCRIPTS/$1" >/dev/null 2>&1
}
hook gate-check.sh "{\"hook_event_name\":\"Stop\",\"session_id\":\"s\",\"last_assistant_message\":\"Готово.\",\"cwd\":\"$LG\"}"
[ ! -e "$LG/.opencode/logs" ] || fail "журнал: хук завёл .opencode/logs/ в неподготовленном проекте" ""
mkdir -p "$LG/.opencode/logs"
hook gate-check.sh "{\"hook_event_name\":\"Stop\",\"session_id\":\"s\",\"last_assistant_message\":\"Готово.\",\"cwd\":\"$LG\"}"
hook gate-check.sh "{\"hook_event_name\":\"Stop\",\"session_id\":\"s\",\"last_assistant_message\":\"Взять uuid?\",\"cwd\":\"$LG\"}"
hook guard-bash.sh "{\"tool_input\":{\"command\":\"echo SECRETTEXT > .env\"},\"cwd\":\"$LG\"}"
hook protect-paths.sh "{\"tool_input\":{\"file_path\":\"$LG/.env\"},\"cwd\":\"$LG\"}"
J="$LG/.opencode/logs/agents.jsonl"
jl() { python3 -c 'import json,sys
rows=[json.loads(l) for l in open(sys.argv[1])]
want=dict(kv.split("=",1) for kv in sys.argv[2:])
sys.exit(0 if any(all(str(r.get(k))==v for k,v in want.items()) for r in rows) else 1)' "$J" "$@"; }
[ "$(grep -c '"event": "turn"' "$J" 2>/dev/null)" = "2" ] \
  || fail "журнал: закрытие хода записано не на каждом Stop" "$(cat "$J" 2>/dev/null)"
jl event=gate decision=block "failed_at===> tests" branch=master \
  || jl event=gate decision=block "failed_at===> tests" branch=main \
  || fail "журнал: красный гейт без места падения или ветки" "$(cat "$J")"
jl event=gate decision=released_on_question \
  || fail "журнал: отпуск на вопросе не записан" "$(cat "$J")"
jl event=guard hook=guard-bash decision=deny class=write-protected target=.env \
  || fail "журнал: запрет guard-bash не записан" "$(cat "$J")"
jl event=guard hook=protect-paths decision=deny class=write-protected target=.env \
  || fail "журнал: запрет protect-paths не записан" "$(cat "$J")"
grep -q SECRETTEXT "$J" && fail "журнал: в него попал текст команды" ""
# Ходы и запреты — ещё не «агенты работали»: observe.log ждёт запуска сабагента.
[ "$(verdict "$LG" observe.log)" = "fail" ] \
  || fail "observe.log: журнал без запусков агентов принят" "$(detail "$LG" observe.log)"
printf '{"event": "SubagentStop", "agent_type": "x"}\n' >> "$J"
[ "$(verdict "$LG" observe.log)" = "ok" ] \
  || fail "observe.log: запуск агента в журнале не найден" "$(detail "$LG" observe.log)"
rm -rf "$LG"

# --- check.split: быстрый гейт хода — полная проверка перед слиянием ---------
# ADR-0015: поделил гейт — CI на PR обязан гонять check.sh полностью.
CS=$(mktemp -d); mkdir -p "$CS/.opencode" "$CS/.github/workflows"; git -C "$CS" init -q
printf '#!/usr/bin/env bash\nmake check\n' > "$CS/.opencode/check.sh"
detail "$CS" check.split | grep -q 'полную проверку' \
  || fail "check.split: неподелённый гейт не принят" "$(detail "$CS" check.split)"
printf '#!/usr/bin/env bash\n# пример: MUAGBA_GATE_EVENT=Stop\nmake check\n' > "$CS/.opencode/check.sh"
detail "$CS" check.split | grep -q 'полную проверку' \
  || fail "check.split: пример в комментарии принят за деление" "$(detail "$CS" check.split)"
printf '#!/usr/bin/env bash\n[ -n "${MUAGBA_GATE_EVENT:-}" ] && { make lint; exit 0; }\nmake check\n' > "$CS/.opencode/check.sh"
detail "$CS" check.split | grep -q 'CI не вызывает' \
  || fail "check.split: быстрый гейт без CI принят" "$(detail "$CS" check.split)"
printf 'on:\n  push:\n    branches: [main]\njobs:\n  c:\n    steps:\n      - run: ./.opencode/check.sh\n' > "$CS/.github/workflows/ci.yml"
detail "$CS" check.split | grep -q 'без триггера pull_request' \
  || fail "check.split: CI только на push принят за проверку перед слиянием" "$(detail "$CS" check.split)"
printf 'on:\n  pull_request:\njobs:\n  c:\n    steps:\n      - run: ./.opencode/check.sh\n        env:\n          MUAGBA_GATE_EVENT: Stop\n' > "$CS/.github/workflows/ci.yml"
detail "$CS" check.split | grep -q 'задаёт MUAGBA_GATE_EVENT' \
  || fail "check.split: CI с быстрой частью принят" "$(detail "$CS" check.split)"
printf 'on:\n  push:\n    branches: [main]\n  pull_request:\njobs:\n  c:\n    steps:\n      - run: ./.opencode/check.sh\n' > "$CS/.github/workflows/ci.yml"
[ "$(verdict "$CS" check.split)" = ok ] || fail "check.split: CI на PR не засчитан" "$(detail "$CS" check.split)"
rm -rf "$CS"

# Каркас check.sh: гейт гоняет быструю цель, если она есть; иначе — полную.
TC=$(mktemp -d); mkdir -p "$TC/.opencode"
cp "$SCRIPTS/../tests/fixtures/checks/legacy-check.sh" "$TC/.opencode/check.sh"
cp "$SCRIPTS/../template/.opencode/check-frames.py" "$TC/.opencode/"
printf 'check:\n\t@echo FULL\ncheck-quick:\n\t@echo QUICK\n' > "$TC/Makefile"
OUT=$(cd "$TC" && MUAGBA_GATE_EVENT=Stop bash .opencode/check.sh 2>&1)
printf '%s' "$OUT" | grep -q QUICK && ! printf '%s' "$OUT" | grep -q FULL \
  || fail "каркас check.sh: гейт не пошёл по быстрой части" "$OUT"
OUT=$(cd "$TC" && bash .opencode/check.sh 2>&1)
printf '%s' "$OUT" | grep -q FULL || fail "каркас check.sh: без события не полная проверка" "$OUT"
printf 'check:\n\t@echo FULL\n' > "$TC/Makefile"
OUT=$(cd "$TC" && MUAGBA_GATE_EVENT=Stop bash .opencode/check.sh 2>&1)
printf '%s' "$OUT" | grep -q FULL || fail "каркас check.sh: без быстрой цели гейт ничего не проверил" "$OUT"
rm -rf "$TC"

# --- enforce.attribution: в OpenCode автоматической подписи нет ------------
AT=$(mktemp -d); mkdir -p "$AT/.opencode"; git -C "$AT" init -q
[ "$(verdict "$AT" enforce.attribution)" = "skip" ] \
  || fail "enforce.attribution: проба не стала неприменимой" "$(detail "$AT" enforce.attribution)"
rm -rf "$AT"

# --- log-agent: сводка стенограммы сабагента на SubagentStop ---------------
# Модель, effort и токены запуска — в журнал: стенограммы живут 30 дней, а
# выбирать модель под класс задачи можно только по накопленным данным.
LA=$(mktemp -d); mkdir -p "$LA/p/.opencode/logs"
cat > "$LA/t.jsonl" <<'JL'
{"type":"user","timestamp":"2026-09-30T10:00:00Z","message":{"role":"user","content":"задача"}}
{"type":"assistant","timestamp":"2026-09-30T10:00:05Z","requestId":"r1","effort":"medium","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":10,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200,"output_tokens":50}}}
{"type":"assistant","timestamp":"2026-09-30T10:00:06Z","requestId":"r1","effort":"medium","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":10,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200,"output_tokens":50}}}
{"type":"system","subtype":"compact_boundary","timestamp":"2026-09-30T10:06:00Z","compactMetadata":{"trigger":"auto","preTokens":1200}}
{"type":"assistant","timestamp":"2026-09-30T10:07:00Z","requestId":"r2","effort":"medium","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":5,"cache_read_input_tokens":3000,"cache_creation_input_tokens":0,"output_tokens":70}}}
JL
la() {  # <событие> [лишние поля] → запуск хука
  printf '{"hook_event_name":"%s","agent_id":"a1","agent_type":"muagba-base:implementer","session_id":"s","cwd":"%s"%s}' \
    "$1" "$LA/p" "${2:-}" | CLAUDE_PROJECT_DIR="$LA/p" bash "$SCRIPTS/log-agent.sh"
}
printf '{"agentType":"muagba-base:implementer","description":"fix/причина: гонка в форме"}' > "$LA/t.meta.json"
la SubagentStop ",\"agent_transcript_path\":\"$LA/t.jsonl\""
python3 - "$LA/p/.opencode/logs/agents.jsonl" <<'PY' || fail "log-agent: сводка стенограммы неверна" "$(cat "$LA/p/.opencode/logs/agents.jsonl")"
import json, sys
r = json.loads(open(sys.argv[1]).read().splitlines()[-1])
# Описание запуска — из .meta.json: в нём вид работы и шаг (ADR-0020).
assert r.get("description") == "fix/причина: гонка в форме", r
# r1 записан дважды — один запрос; токены не удвоены
assert (r["model"], r["effort"], r["requests"]) == ("claude-sonnet-5-5", "medium", 2), r
assert (r["tok_in"], r["tok_cache_read"], r["tok_cache_write"], r["tok_out"]) == (15, 4000, 200, 120), r
assert r["first_ts"] == "2026-09-30T10:00:00Z" and r["last_ts"] == "2026-09-30T10:07:00Z", r
# Размер задачи: одно уплотнение, наибольший контекст запроса — r2, 3005.
assert (r["compactions"], r["ctx_max"]) == (1, 3005), r
PY
# Без стенограммы и на SubagentStart — запись о запуске всё равно есть, без сводки.
la SubagentStop ",\"agent_transcript_path\":\"$LA/нет.jsonl\""
la SubagentStart
python3 - "$LA/p/.opencode/logs/agents.jsonl" <<'PY' || fail "log-agent: без стенограммы запись потеряна или со сводкой" "$(cat "$LA/p/.opencode/logs/agents.jsonl")"
import json, sys
rs = [json.loads(l) for l in open(sys.argv[1])]
assert len(rs) == 3 and "model" not in rs[1] and "model" not in rs[2], rs
assert "description" not in rs[1] and "description" not in rs[2], rs
PY
rm -rf "$LA"

# --- pipeline_queues: очереди конвейера по стенограмме координатора --------
# Исполнитель готов → координатор поручил ревью → правки → слияние. Уведомление
# о готовности, пока координатор занят, лежит в очереди: «готово» — постановка.
PQ=$(mktemp -d)
python3 - "$PQ/s.jsonl" <<'PY'
import json, sys
L = []
def at(m): return f"2026-10-01T10:{m:02d}:00Z"
def use(m, uid, name, inp): L.append({"type": "assistant", "timestamp": at(m), "message": {"content": [{"type": "tool_use", "id": uid, "name": name, "input": inp}]}})
def res(m, uid, extra=None, content=""): L.append({"type": "user", "timestamp": at(m), "message": {"content": [{"type": "tool_result", "tool_use_id": uid, "content": content}]}, **({"toolUseResult": extra} if extra else {})})
def note(aid): return f"<task-notification>\n<task-id>{aid}</task-id>\n<status>completed</status>\n</task-notification>"
use(0, "u1", "Agent", {"description": "T001 исполнитель", "prompt": "задача", "subagent_type": "muagba-base:implementer"})
res(0, "u1", {"agentId": "A1", "isAsync": True, "status": "async_launched"})
L.append({"type": "queue-operation", "operation": "enqueue", "timestamp": at(10), "content": note("A1")})
L.append({"type": "attachment", "timestamp": at(12), "attachment": {"type": "queued_command", "prompt": note("A1")}})
use(13, "q1", "AskUserQuestion", {"questions": []})
use(15, "u2", "Agent", {"description": "Ревью T001", "prompt": "проверь", "subagent_type": "muagba-base:reviewer"})
res(15, "u2", {"agentId": "A2", "isAsync": True, "status": "async_launched"})
L.append({"type": "user", "timestamp": at(20), "message": {"content": note("A2")}})
use(25, "s1", "SendMessage", {"to": "A1", "message": "поправь"})
L.append({"type": "queue-operation", "operation": "enqueue", "timestamp": at(30), "content": note("A1")})
use(31, "b1", "Bash", {"command": 'gh pr create --base develop --title "T001: схема"'})
res(31, "b1", content="https://github.com/o/r/pull/7")
use(40, "b2", "Bash", {"command": "gh pr merge 7 --merge"})
open(sys.argv[1], "w").write("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in L))
PY
OUT=$(python3 "$SCRIPTS/pipeline_queues.py" --transcripts "$PQ" --csv "$PQ/out" 2>&1)
python3 - "$PQ/out" <<'PY' || fail "pipeline_queues: цепочка задачи посчитана неверно" "$OUT"
import csv, sys
w = [(r["role_or_after"], float(r["min"])) for r in csv.DictReader(open(sys.argv[1] + "/pipeline-work.csv"))]
q = [(r["role_or_after"], r["next"], float(r["min"])) for r in csv.DictReader(open(sys.argv[1] + "/pipeline-queue.csv"))]
assert w == [("muagba-base:implementer", 10.0), ("muagba-base:reviewer", 5.0), ("muagba-base:implementer", 5.0)], w
assert q == [("muagba-base:implementer", "muagba-base:reviewer", 5.0),
             ("muagba-base:reviewer", "правки: muagba-base:implementer", 5.0),
             ("muagba-base:implementer", "слияние", 10.0)], q
PY
printf '%s' "$OUT" | grep -q 'AskUserQuestion ×1' || fail "pipeline_queues: вопрос владельцу в очереди не показан" "$OUT"
printf '%s' "$OUT" | grep -q '| T001 | muagba-base:implementer | muagba-base:reviewer | 5.0 | 2.0 |' \
  || fail "pipeline_queues: ожидание доставки уведомления не посчитано" "$OUT"

# Номера задач в спеках начинаются заново: T008 спеки 015 и T008 спеки 016 —
# разные задачи. Склеенные, они давали «очередь» от конца одной до начала
# другой — у narta по шесть часов, которых не было.
python3 - "$PQ/s.jsonl" <<'PY'
import json, sys
L = []
def at(h, m): return f"2026-10-01T{h:02d}:{m:02d}:00Z"
def use(t, uid, inp): L.append({"type": "assistant", "timestamp": at(*t), "message": {"content": [{"type": "tool_use", "id": uid, "name": "Agent", "input": inp}]}})
def res(t, uid, aid): L.append({"type": "user", "timestamp": at(*t), "message": {"content": [{"type": "tool_result", "tool_use_id": uid, "content": ""}]}, "toolUseResult": {"agentId": aid, "isAsync": True, "status": "async_launched"}})
def note(t, aid): L.append({"type": "user", "timestamp": at(*t), "message": {"content": f"<task-notification><task-id>{aid}</task-id></task-notification>"}})
use((10, 0), "u1", {"description": "015 T008 отказ", "prompt": "задача", "subagent_type": "muagba-base:implementer"})
res((10, 0), "u1", "A1")
note((10, 20), "A1")
use((16, 0), "u2", {"description": "Реализуй", "prompt": "задачу T008 спеки 016", "subagent_type": "muagba-base:implementer"})
res((16, 0), "u2", "A2")
note((16, 30), "A2")
open(sys.argv[1], "w").write("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in L))
PY
OUT=$(python3 "$SCRIPTS/pipeline_queues.py" --transcripts "$PQ" --csv "$PQ/out" 2>&1)
python3 - "$PQ/out" <<'PY' || fail "pipeline_queues: задачи разных спек с одним номером склеены" "$OUT"
import csv, sys
w = sorted(r["task"] for r in csv.DictReader(open(sys.argv[1] + "/pipeline-work.csv")))
q = list(csv.DictReader(open(sys.argv[1] + "/pipeline-queue.csv")))
assert w == ["015 T008", "016 T008"], w
assert q == [], q
PY
rm -rf "$PQ"

# --- pipeline_queues: сессии OpenCode из SQLite -----------------------------
# У OpenCode нет стенограмм в файлах: работа ролей и ожидание родителя
# считаются по session_v2/session_message/session_part.
OC=$(mktemp -d); mkdir -p "$OC/project"
python3 - "$OC/db" "$OC/project" <<'PY'
import json, sqlite3, sys
db, root = sys.argv[1], sys.argv[2]
c = sqlite3.connect(db)
c.executescript("""
create table project(id text, worktree text);
create table session_v2(id text, project_id text, parent_id text, title text);
create table session_message(id text, session_id text, type text, time_created integer, data text);
create table session_part(message_id text, session_id text, type text, data text);
""")
t0 = 1_700_000_000_000
c.execute("insert into project values ('p', ?)", (root,))
c.execute("insert into session_v2 values ('main','p',null,'Задача T001: проверка')")
c.execute("insert into session_v2 values ('c1','p','main','muagba: reviewer')")
def msg(mid, sid, typ, t, data):
    c.execute("insert into session_message values (?,?,?,?,?)", (mid, sid, typ, t, json.dumps(data)))
msg('m1', 'c1', 'assistant', t0, {'agent': 'reviewer'})
msg('m2', 'c1', 'assistant', t0 + 10 * 60 * 1000, {'agent': 'reviewer'})
msg('m3', 'main', 'assistant', t0 + 12 * 60 * 1000, {})
c.execute("insert into session_part values ('m2','c1','tool',?)",
          (json.dumps({'name': 'shell', 'state': {'input': {'command': 'git push origin main'}}}),))
c.execute("insert into session_part values ('m3','main','tool',?)",
          (json.dumps({'name': 'read', 'state': {'input': {}}}),))
c.commit()
PY
OUT=$(python3 "$SCRIPTS/pipeline_queues.py" --opencode "$OC/db" --cwd "$OC/project" --csv "$OC/out" 2>&1) \
  || fail "pipeline_queues --opencode: отчёт не построен" "$OUT"
printf '%s' "$OUT" | grep -q '| reviewer | 1 | 10.0 | 2.0 |' \
  || fail "pipeline_queues --opencode: работа роли или ожидание родителя неверны" "$OUT"
printf '%s' "$OUT" | grep -q '| T001 | reviewer | 1 | 10.0 | 2.0 |' \
  || fail "pipeline_queues --opencode: задача не названа" "$OUT"
grep -q 'T001,reviewer,10.00,2.00' "$OC/out/pipeline-opencode.csv" \
  || fail "pipeline_queues --opencode: CSV не собран" "$(cat "$OC/out/pipeline-opencode.csv" 2>/dev/null)"
printf '%s' "$OUT" | grep -q 'git push 1' || fail "pipeline_queues --opencode: вызовы инструментов не посчитаны" "$OUT"
rm -rf "$OC"

# --- ночной режим (ADR-0016) -----------------------------------------------
# Старые тесты клодовского лаунчера. В OpenCode ночь сделана иначе
# (`opencode-night` + `permission.evaluate`), и эти проверки к ней не относятся.
# Пока они остаются для клодовской ветки; в OpenCode-форке файла нет — блок пропускается.
if [ -x "$SCRIPTS/../template/.opencode/claude-night" ]; then
# Ночью вопрос человеку висел до утра. Хук отвечает отказом с причиной и
# пишет нужное в утренний список; лаунчер не стартует ночь без подготовки.
NM=$(mktemp -d); mkdir -p "$NM/p/.opencode/logs"
nm() {  # <json> → stdout хука в ночном режиме
  printf '%s' "$1" | CLAUDE_PROJECT_DIR="$NM/p" MUAGBA_MODE=night bash "$SCRIPTS/log-wait.sh"
}
OUT=$(nm '{"hook_event_name":"PermissionRequest","tool_name":"AskUserQuestion","session_id":"s","cwd":"'"$NM/p"'","tool_input":{"questions":[{"question":"Какой тип id?","options":[{"label":"uuid"},{"label":"bigint"}]}]}}')
printf '%s' "$OUT" | grep -q '"behavior": "deny"' || fail "ночь: вопрос человеку не отклонён" "$OUT"
grep -q 'Какой тип id?.*uuid; bigint' "$NM/p/.opencode/logs/morning.md" \
  || fail "ночь: вопрос не записан в утренний список" "$(cat "$NM/p/.opencode/logs/morning.md" 2>/dev/null)"
OUT=$(nm '{"hook_event_name":"PermissionRequest","tool_name":"Bash","session_id":"s","cwd":"'"$NM/p"'","agent_type":"implementer","tool_input":{"command":"rm SECRETTEXT","description":"Удалить старый снимок"}}')
printf '%s' "$OUT" | grep -q '"behavior": "deny"' || fail "ночь: действие не отклонено" "$OUT"
grep -q 'implementer · нужно разрешение: Bash — Удалить старый снимок' "$NM/p/.opencode/logs/morning.md" \
  || fail "ночь: действие не записано в утренний список" "$(cat "$NM/p/.opencode/logs/morning.md")"
grep -q SECRETTEXT "$NM/p/.opencode/logs/morning.md" "$NM/p/.opencode/logs/agents.jsonl" && fail "ночь: текст команды попал в записи" ""
grep -q '"event": "night_deferred"' "$NM/p/.opencode/logs/agents.jsonl" || fail "ночь: отложенное не в журнале" ""
grep -q '"event": "wait"' "$NM/p/.opencode/logs/agents.jsonl" && fail "ночь: отказ записан как ожидание" ""
# Днём — по-прежнему вопрос человеку: хук решения не возвращает.
OUT=$(printf '{"hook_event_name":"PermissionRequest","tool_name":"Bash","session_id":"s","tool_input":{"command":"rm x"}}' \
  | CLAUDE_PROJECT_DIR="$NM/p" bash "$SCRIPTS/log-wait.sh")
[ -z "$OUT" ] || fail "день: хук ожидания вернул решение" "$OUT"

# Лаунчер: без подготовки сначала подготовка, ночь — после «y».
TPL="$SCRIPTS/../template/.opencode"
# Лаунчер берёт базовые ночные правила из установленного плагина.
mkdir -p "$NM/home/.opencode/plugins"
printf '{"plugins":{"muagba-base@muagba-pro":[{"scope":"user","installPath":"%s"}]}}' "$(cd "$SCRIPTS/.." && pwd)" \
  > "$NM/home/.opencode/plugins/installed_plugins.json"
mkdir -p "$NM/l/.opencode/night"; cp "$TPL/opencode-night" "$NM/l/.opencode/"; cp "$TPL/night/settings.json" "$NM/l/.opencode/night/"
cat > "$NM/fake" <<SH
#!/usr/bin/env bash
echo "\$MUAGBA_MODE|\$*" >> "$NM/calls"
pwd >> "$NM/dirs"
if [ "\$1" = /muagba-base:night-prep ] && [ -f "$NM/prep-writes" ]; then
  printf '{"date":"%s","allow_rules":["Удаление build/ в T019"],"allow_commands":["Bash(make clean)"],"dangerous":["миграция тестовой базы"]}' "\$(date +%F)" > "\$MUAGBA_NIGHT_APPROVED"
fi
for a in "\$@"; do case "\$prev" in --settings) cp "\$a" "$NM/merged.json";; esac; prev="\$a"; done
SH
chmod +x "$NM/fake"
(cd "$NM/l" && echo y | HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night >/dev/null 2>&1); CODE=$?
[ "$CODE" = 1 ] && grep -q '^|/muagba-base:night-prep' "$NM/calls" && ! grep -q '^night|' "$NM/calls" \
  || fail "лаунчер: ночь без утверждённых разрешений" "$(cat "$NM/calls")"
: > "$NM/calls"; touch "$NM/prep-writes"
# --resume: ночь — в каталоге сессии, а не там, где лежит лаунчер (у narta
# лаунчер в дереве координатора, сессия — в основном checkout).
mkdir -p "$NM/home/.opencode/projects/x" "$NM/sess"; : > "$NM/dirs"
printf '{"type":"mode"}\n{"cwd":"%s","type":"user"}\n' "$NM/sess" > "$NM/home/.opencode/projects/x/abc.jsonl"
OUT=$(cd "$NM/l" && echo y | HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night --resume abc 2>&1)
grep -q '^|/muagba-base:night-prep' "$NM/calls" || fail "лаунчер: подготовка не запущена" "$(cat "$NM/calls")"
[ "$(sort -u "$NM/dirs")" = "$NM/sess" ] || fail "лаунчер: подготовка или ночь не в каталоге сессии" "$(cat "$NM/dirs")"
grep -q '^night|--permission-mode auto --settings .* --resume abc' "$NM/calls" \
  || fail "лаунчер: ночь не в режиме auto с правилами" "$(cat "$NM/calls")"
printf '%s' "$OUT" | grep -q 'ОПАСНОЕ, утверждено явно: миграция тестовой базы' || fail "лаунчер: опасное не показано" "$OUT"
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert 'Удаление build/ в T019' in d['autoMode']['allow'] and 'Bash(make clean)' in d['permissions']['allow'] and d['autoMode']['hard_deny']" "$NM/merged.json" \
  || fail "лаунчер: утверждённое не попало в правила ночи" "$(cat "$NM/merged.json")"
: > "$NM/calls"; (cd "$NM/l" && echo n | HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night >/dev/null 2>&1)
[ ! -s "$NM/calls" ] || fail "лаунчер: ночь стартовала без «y» или подготовка повторилась" "$(cat "$NM/calls")"
(cd "$NM/l" && echo y | HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night --resume нетакой >/dev/null 2>&1); CODE=$?
[ "$CODE" = 1 ] && [ ! -s "$NM/calls" ] || fail "лаунчер: несуществующая сессия не остановила запуск" "$(cat "$NM/calls")"

# Из сессии (/muagba-base:night): --yes --bg — без терминала, ночь в фоне.
: > "$NM/calls"; mv "$NM/l/.opencode/night/approved.json" "$NM/appr.bak"
(cd "$NM/l" && HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night --yes --bg --resume abc </dev/null >/dev/null 2>&1); CODE=$?
[ "$CODE" = 1 ] && [ ! -s "$NM/calls" ] || fail "лаунчер --yes: ночь без подготовки" "$(cat "$NM/calls")"
mv "$NM/appr.bak" "$NM/l/.opencode/night/approved.json"
OUT=$(cd "$NM/l" && HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night --yes --bg --resume abc </dev/null 2>&1); CODE=$?
[ "$CODE" = 0 ] && grep -q '^night|--bg --permission-mode auto --settings .* --resume abc Ночь началась' "$NM/calls" \
  || fail "лаунчер --bg: ночь не в фоне или без поручения" "$(cat "$NM/calls"; echo; echo "$OUT")"
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert d['env']['MUAGBA_MODE']=='night'" "$NM/merged.json" \
  || fail "лаунчер: пометка ночи не в настройках сессии" "$(cat "$NM/merged.json")"
printf '%s' "$OUT" | grep -q 'закройте' || fail "лаунчер --bg: нет напоминания закрыть дневную сессию" "$OUT"
# Пометка ночи сессии — от лаунчера: по ней утро снимает ночь (0.22.6).
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert d['via']=='launcher' and d['cwd']==sys.argv[2] and not d.get('ended'), d" \
  "$NM/home/.opencode/muagba-night/sessions/abc.json" "$NM/sess" || fail "лаунчер: нет пометки ночи сессии" "$(ls "$NM/home/.opencode/muagba-night/sessions" 2>&1)"
grep -q '^night|.*--resume abc Ночь началась' "$NM/calls" || fail "лаунчер: ночь без поручения — сессия ждала бы ввода" "$(cat "$NM/calls")"
# Без --resume номер новой сессии задаёт лаунчер — иначе пометку не поставить.
: > "$NM/calls"
(cd "$NM/l" && HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night --yes </dev/null >/dev/null 2>&1)
NEWSID=$(sed -n 's/^night|.*--session-id \([0-9a-f-]*\).*/\1/p' "$NM/calls")
[ -n "$NEWSID" ] && [ -e "$NM/home/.opencode/muagba-night/sessions/$NEWSID.json" ] \
  || fail "лаунчер: новая сессия без номера или без пометки" "$(cat "$NM/calls")"
# --approved: утверждённое этой сессии, а не лежащее рядом с лаунчером.
# 06.11 у narta лаунчер основного checkout'а взял approved.json от 04.11.
mkdir -p "$NM/wt"; printf '{"date":"%s","tasks":["T030 из дерева"]}' "$(date +%F)" > "$NM/wt/appr.json"
: > "$NM/calls"
OUT=$(cd "$NM/l" && HOME="$NM/home" CLAUDE_BIN="$NM/fake" bash .opencode/opencode-night --yes --approved "$NM/wt/appr.json" --resume abc </dev/null 2>&1)
printf '%s' "$OUT" | grep -q 'T030 из дерева' && grep -q "Работай по плану из $NM/wt/appr.json" "$NM/calls" \
  && ! grep -q -- '--approved' "$NM/calls" || fail "лаунчер: --approved не принят или ушёл в claude" "$(cat "$NM/calls"; echo "$OUT")"

# Поиск лаунчера без привязки к каталогу: из основного checkout — в дереве.
mkdir -p "$NM/m"; git -C "$NM/m" init -q; git -C "$NM/m" -c user.name=t -c user.email=t@t commit -q --allow-empty -m i
git -C "$NM/m" worktree add -q "$NM/m/.opencode/worktrees/coord" 2>/dev/null
[ "$(python3 "$SCRIPTS/night_locate.py" "$NM/m" | python3 -c 'import json,sys; print(json.load(sys.stdin)["launcher"])')" = None ] \
  || fail "night_locate: нашёл лаунчер там, где его нет" ""
mkdir -p "$NM/m/.opencode/worktrees/coord/.opencode/night"
cp "$TPL/opencode-night" "$NM/m/.opencode/worktrees/coord/.opencode/"; cp "$TPL/night/settings.json" "$NM/m/.opencode/worktrees/coord/.opencode/night/"
printf '{"date":"%s"}' "$(date +%F)" > "$NM/m/.opencode/worktrees/coord/.opencode/night/approved.json"
python3 "$SCRIPTS/night_locate.py" "$NM/m" | grep -q '"launcher": "'"$NM"'/m/.opencode/worktrees/coord/.opencode/opencode-night".*"approved_today": true' \
  || fail "night_locate: лаунчер в дереве координатора не найден из основного checkout" "$(python3 "$SCRIPTS/night_locate.py" "$NM/m")"

# Ночь — у одной сессии (0.22.6): только процесс, запущенный лаунчером.
# night_switch on ничего не включает, а выдаёт строки запуска; пометку
# ставит лаунчер (mark); off закрывает её — хуки сразу дневные, права
# уходят перезапуском. До 0.22.6 ночь лаунчера для off не существовала:
# «Ночь не включена» у сессий, которые всё ещё отказывали (narta, 09.11).
NH="$NM/nh"; mkdir -p "$NH/.opencode" "$NM/np/.opencode/night" "$NM/np/.opencode/logs"; git -C "$NM/np" init -q
cp "$TPL/night/settings.json" "$TPL/opencode-night" "$NM/np/.opencode/" 2>/dev/null; mv "$NM/np/.opencode/settings.json" "$NM/np/.opencode/night/settings.json"
printf '{"permissions":{"allow":["Bash(ls)"]},"autoMode":{"environment":["своё"]},"theme":"dark"}\n' > "$NH/.opencode/settings.json"
cp "$NH/.opencode/settings.json" "$NM/user.before.json"
sw() { HOME="$NH" MUAGBA_MODE="${MODE:-}" python3 "$SCRIPTS/night_switch.py" "$@" --cwd "$NM/np"; }
lw() {  # <сессия> → stdout хука ожидания
  printf '{"hook_event_name":"PermissionRequest","tool_name":"Bash","session_id":"%s","tool_input":{"command":"rm x"}}' "$1" \
    | HOME="$NH" MUAGBA_MODE="${MODE:-}" CLAUDE_PROJECT_DIR="$NM/np" bash "$SCRIPTS/log-wait.sh"
}
FL="$NH/.opencode/muagba-night/sessions"
sw on --session S1 >/dev/null && fail "night_switch on: строки запуска без утверждённого" ""
printf '{"date":"%s","allow_rules":["Удаление build/ в T7"]}' "$(date +%F)" > "$NM/np/.opencode/night/approved.json"
mkdir -p "$NM/np/wt/.opencode/night"; printf '{"date":"%s"}' "$(date +%F)" > "$NM/np/wt/.opencode/night/approved.json"
OUT=$(sw on --session S1 --approved "$NM/np/wt/.opencode/night/approved.json") || fail "night_switch on: отказал при утверждённом" "$OUT"
printf '%s' "$OUT" | grep -q "opencode-night --yes --approved $NM/np/wt/.opencode/night/approved.json --resume S1" \
  || fail "night_switch on: нет строки лаунчера с --approved и --resume" "$OUT"
printf '%s' "$OUT" | grep -q '/exit' || fail "night_switch on: нет /exit перед лаунчером" "$OUT"
cmp -s "$NH/.opencode/settings.json" "$NM/user.before.json" && [ ! -e "$FL/S1.json" ] \
  || fail "night_switch on: тронул настройки человека или поставил пометку" "$(cat "$NH/.opencode/settings.json")"
# Лаунчер поставил пометку S1 и S2 — обе сессии ночные, остальные нет.
sw mark --session S1 --approved a.json >/dev/null; sw mark --session S2 >/dev/null
MODE=night sw on --session S1 >/dev/null && fail "night_switch on: ночной сессии снова выданы строки запуска" ""
printf '%s' "$(MODE=night lw S1)" | grep -q '"behavior": "deny"' || fail "ночь лаунчера: вопрос не отклонён" "$(MODE=night lw S1)"
[ -z "$(lw S2)" ] || fail "ночь: пометка без окружения лаунчера сделала сессию ночной" "$(lw S2)"
sw status --session S1 | grep -q 'Ночных сессий: 2' || fail "night_switch status: не видно двух ночных сессий" "$(sw status --session S1)"
# Утро в S1: хуки дневные сразу, строка перезапуска; S2 остаётся ночной.
OUT=$(MODE=night sw off --session S1)
printf '%s' "$OUT" | grep -q 'claude --resume S1' || fail "night_switch off: нет строки перезапуска" "$OUT"
printf '%s' "$OUT" | grep -q 'Ночными остались: S2' || fail "night_switch off: не названа оставшаяся ночная" "$OUT"
[ -z "$(MODE=night lw S1)" ] || fail "night_switch off: хук всё ещё отказывает вместо человека" "$(MODE=night lw S1)"
MODE=night sw status --session S1 | grep -q 'ночь снята' || fail "night_switch status: снятая ночь этой сессии не видна" "$(MODE=night sw status --session S1)"
MODE=night sw off --session S1 | grep -q 'уже снята' || fail "night_switch off: повтор не сказал, что ночь уже снята" ""
# Не ночная при двух ночных чужую ночь не снимает; --all снимает всех.
sw mark --session S3 >/dev/null
sw off --session S4 >/dev/null && fail "night_switch off: не ночная сессия сняла чужую ночь из нескольких" ""
OUT=$(sw off --all --session S4)
printf '%s' "$OUT" | grep -q 'claude --resume S2' && printf '%s' "$OUT" | grep -q 'claude --resume S3' \
  || fail "night_switch off --all: нет строк перезапуска каждой" "$OUT"
sw status | grep -q 'Ночь не включена' || fail "night_switch off --all: ночные остались" "$(sw status)"
# Одна ночная — утро в другой сессии снимает её.
sw mark --session S5 >/dev/null; sw off --session S9 >/dev/null
grep -q '"ended"' "$FL/S5.json" || fail "night_switch off: единственная ночь не снята из другой сессии" ""
# Лаунчер старше 0.22.6 пометку не ставит: off ночной сессии заводит закрытую.
MODE=night sw off --session S6 >/dev/null; grep -q '"ended"' "$FL/S6.json" 2>/dev/null \
  || fail "night_switch off: ночь старого лаунчера не снята" ""
# Остатки ночи в той же сессии (до 0.22.6): off убирает правила из настроек.
python3 - "$NH/.opencode" <<'PY'
import json, sys
h = sys.argv[1]
s = json.load(open(h + "/settings.json"))
s["autoMode"].setdefault("allow", []).append("ночное правило")
json.dump(s, open(h + "/settings.json", "w"))
json.dump({"sessions": {"L1": {}}, "added": {"autoMode.allow": [{"item": "ночное правило", "sessions": ["L1"]}]}},
          open(h + "/muagba-night/state.json", "w"))
open(h + "/muagba-night/sessions/L1.json", "w").write("{}")
PY
sw status | grep -q 'старой схемы' || fail "night_switch status: остатки старой схемы не видны" "$(sw status)"
sw off --session S9 >/dev/null
python3 -c "import json,sys; a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[2])); assert a==b, (a,b)" \
  "$NH/.opencode/settings.json" "$NM/user.before.json" || fail "night_switch off: правила старой схемы не убраны" "$(cat "$NH/.opencode/settings.json")"
[ ! -e "$NH/.opencode/muagba-night/state.json" ] && [ ! -e "$FL/L1.json" ] || fail "night_switch off: состояние старой схемы осталось" ""

# Старт сессии и пометка: поднята не лаунчером — пометка снимается; закрытая
# до начала этой ночи (старый лаунчер, вчерашнее утро) — тоже.
st() { printf '{"cwd":"%s","session_id":"%s"}' "$NM/np" "$1" | HOME="$NH" MUAGBA_MODE="${MODE:-}" MUAGBA_NIGHT_START="${START:-}" python3 "$SCRIPTS/night_status.py"; }
sw mark --session S7 >/dev/null; st S7 >/dev/null
[ ! -e "$FL/S7.json" ] || fail "night_status: пометка сессии, поднятой без лаунчера, осталась" ""
sw mark --session S8 >/dev/null
MODE=night START=$(date -Is) st S8 | grep -q 'Ночной режим (ADR-0016)' || fail "night_status: ночная сессия без напоминания" ""
[ -e "$FL/S8.json" ] || fail "night_status: пометка ночной сессии снята" ""
MODE=night sw off --session S8 >/dev/null
OUT=$(MODE=night START=$(date -d '+1 min' -Is 2>/dev/null || date -v+1M +%Y-%m-%dT%H:%M:%S%z) st S8)
printf '%s' "$OUT" | grep -q 'Ночной режим (ADR-0016)' && [ ! -e "$FL/S8.json" ] \
  || fail "night_status: закрытая до начала ночи пометка досталась новой ночи" "$OUT"

# Обёртка каркаса .opencode/night-switch: постоянный путь для разрешения,
# находит плагин по installed_plugins.json, сессию берёт из окружения.
cp "$TPL/night-switch" "$NM/np/.opencode/"
mkdir -p "$NM/plug/scripts"; cp "$SCRIPTS"/night_*.py "$NM/plug/scripts/"
printf '{"plugins":{"muagba-base@muagba-pro":[{"scope":"user","installPath":"%s"}]}}' "$NM/plug" > "$NM/inst.json"
mkdir -p "$NH/.opencode/plugins"; cp "$NM/inst.json" "$NH/.opencode/plugins/installed_plugins.json"
(cd "$NM/np" && HOME="$NH" MUAGBA_MODE= CLAUDE_CODE_SESSION_ID=S3 ./.opencode/night-switch on) | grep -q -- '--resume S3' \
  || fail "night-switch: сессия не взята из CLAUDE_CODE_SESSION_ID" ""
(cd "$NM/np" && HOME="$NH" MUAGBA_MODE=night CLAUDE_CODE_SESSION_ID=S3 ./.opencode/night-switch off >/dev/null)
grep -q '"ended"' "$FL/S3.json" || fail "night-switch off: ночь не снята" ""
rm "$NH/.opencode/plugins/installed_plugins.json"
(cd "$NM/np" && HOME="$NH" ./.opencode/night-switch status >/dev/null 2>&1) && fail "night-switch: без плагина не отказал" ""
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert 'Bash(./.opencode/night-switch *)' in d['permissions']['allow']" "$TPL/settings.json" \
  || fail "каркас: нет разрешения на .opencode/night-switch" ""
for s in night day; do
  grep -q '^allowed-tools: Bash(./.opencode/night-switch \*)' "$SCRIPTS/../skills/$s/SKILL.md" || fail "скил $s: нет allowed-tools на night-switch" ""
done

# Старт сессии: подготовка есть, а ночного режима нет — предупредить.
mkdir -p "$NM/s/.opencode/night"; git -C "$NM/s" init -q
ns() { printf '{"cwd":"%s"}' "$NM/s" | env "$@" python3 "$SCRIPTS/night_status.py"; }
[ -z "$(ns MUAGBA_MODE=)" ] || fail "night_status: говорит без подготовки" "$(ns MUAGBA_MODE=)"
printf '{"date":"%s"}' "$(date +%F)" > "$NM/s/.opencode/night/approved.json"
ns MUAGBA_MODE= | grep -q 'systemMessage.*НЕ действует' || fail "night_status: ночь без лаунчера не замечена" "$(ns MUAGBA_MODE=)"
ns MUAGBA_MODE=night | grep -q 'Ночной режим (ADR-0016)' || fail "night_status: ночная сессия без напоминания" "$(ns MUAGBA_MODE=night)"
printf '{"date":"2000-01-01"}' > "$NM/s/.opencode/night/approved.json"
[ -z "$(ns MUAGBA_MODE=)" ] || fail "night_status: вчерашняя подготовка принята за сегодняшнюю" ""

# Проба cycle.night: каркас зелёный; без защиты или без лаунчера — красный.
mkdir -p "$NM/c/.opencode/night"; git -C "$NM/c" init -q
cp "$TPL/night/settings.json" "$NM/c/.opencode/night/"; cp "$TPL/opencode-night" "$TPL/protected-paths.txt" "$NM/c/.opencode/"
[ "$(verdict "$NM/c" cycle.night)" = ok ] || fail "cycle.night: каркас красный" "$(detail "$NM/c" cycle.night)"
grep -v 'opencode-night' "$TPL/protected-paths.txt" > "$NM/c/.opencode/protected-paths.txt"
detail "$NM/c" cycle.night | grep -q 'не под защитой: .opencode/opencode-night' \
  || fail "cycle.night: незащищённый лаунчер принят" "$(detail "$NM/c" cycle.night)"
cp "$TPL/protected-paths.txt" "$NM/c/.opencode/"; chmod -x "$NM/c/.opencode/opencode-night"
detail "$NM/c" cycle.night | grep -q 'нет исполняемого' || fail "cycle.night: неисполняемый лаунчер принят" "$(detail "$NM/c" cycle.night)"
rm -rf "$NM/c/.opencode/night"
detail "$NM/c" cycle.night | grep -q 'не настроен' || fail "cycle.night: без правил принят" "$(detail "$NM/c" cycle.night)"

# Утренний отчёт: отложенное, отказы контролёра, слияния.
mkdir -p "$NM/t/sess/subagents"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"type":"user","timestamp":"%s","message":{"content":[{"type":"tool_result","tool_use_id":"x","content":"Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Self-Modification]. ..."}]}}\n' "$NOW" > "$NM/t/sess/subagents/agent-a.jsonl"
printf '{"type":"assistant","timestamp":"%s","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"gh pr merge 5 --merge"}}]}}\n' "$NOW" > "$NM/t/main.jsonl"
OUT=$(python3 "$SCRIPTS/night_report.py" --cwd "$NM/p" --transcripts "$NM/t" 2>&1)
printf '%s' "$OUT" | grep -q 'Какой тип id?' || fail "night_report: отложенное не показано" "$OUT"
printf '%s' "$OUT" | grep -q 'Self-Modification — 1' || fail "night_report: отказ контролёра не найден" "$OUT"
printf '%s' "$OUT" | grep -q 'слияний PR: 1' || fail "night_report: слияние не посчитано" "$OUT"
printf '%s' "$OUT" | grep -q 'отложено до человека: 2' || fail "night_report: отложенное не посчитано" "$OUT"
# Решения по умолчанию — из коммитов ночи во всех ветках, строки таблиц
# (реестры) — нет; логи — из основного checkout'а, даже из рабочего дерева.
NR="$NM/nr"; git init -q -b main "$NR"; mkdir -p "$NR/.opencode/logs"
printf 'Вопрос из основного.\n' > "$NR/.opencode/logs/morning.md"
printf '.opencode/logs/\n' > "$NR/.gitignore"; git -C "$NR" add -A; git -C "$NR" -c user.name=t -c user.email=t@t commit -qm init
git -C "$NR" worktree add -q "$NR/wt" -b night
printf -- '- T003: без типа — в «не разобран» (Спросить: да)\n| docs/x.md | Спросить: да в реестре |\n' > "$NR/wt/journal.md"
git -C "$NR/wt" add -A; git -C "$NR/wt" -c user.name=t -c user.email=t@t commit -qm night
OUT=$(python3 "$SCRIPTS/night_report.py" --cwd "$NR/wt" --transcripts "$NM/t" 2>&1)
printf '%s' "$OUT" | grep -q 'T003: без типа' || fail "night_report: решение «Спросить: да» из коммита не показано" "$OUT"
printf '%s' "$OUT" | grep -q 'в реестре' && fail "night_report: строка таблицы принята за решение" "$OUT"
printf '%s' "$OUT" | grep -q 'Вопрос из основного' || fail "night_report: из рабочего дерева не прочитан morning.md основного" "$OUT"
# Лаунчер показывает «что делать вместо» рядом с опасным.
printf '{"date":"%s","dangerous":["бюджет MCP"],"instead":["T018: сжать описания, T021 не ждёт"]}' "$(date +%F)" > "$NM/appr.json"
echo '{}' > "$NM/base.json"
python3 "$SCRIPTS/night_rules.py" "$NM/base.json" "$NM/appr.json" "$NM/merged.json" 2>&1 | grep -q 'если не выйдет: T018' \
  || fail "night_rules: «что делать вместо» не показано" "$(python3 "$SCRIPTS/night_rules.py" "$NM/base.json" "$NM/appr.json" "$NM/merged.json" 2>&1)"
rm -rf "$NM"
fi

# --- ночь OpenCode: switch, report, launcher --------------------------------
NS=$(mktemp -d); mkdir -p "$NS/p/.opencode/logs" "$NS/bin"
NSW() { XDG_CONFIG_HOME="$NS/cfg" python3 "$SCRIPTS/night_switch.py" "$@"; }
OUT=$(NSW on --session S1)
printf '%s' "$OUT" | grep -q 'opencode-night' || fail "night_switch on: нет строки лаунчера" "$OUT"
OUT=$(NSW off --session S1)
[ -f "$NS/cfg/opencode/muagba-night/closed/S1.json" ] || fail "night_switch off: нет пометки" "$OUT"
NSW status --session S1 | grep -q 'снята' || fail "night_switch status: снятая ночь не видна" "$(NSW status --session S1)"
NSW off --session S1 | grep -q 'уже снята' || fail "night_switch off: повтор не узнал пометку" ""
NSW on --session S1 >/dev/null
[ ! -f "$NS/cfg/opencode/muagba-night/closed/S1.json" ] || fail "night_switch on: пометка не снята" ""

printf '# Утро\n\n- отложено вручную\n' > "$NS/p/.opencode/logs/morning.md"
printf '{"ts":"2026-01-01T00:00:00","event":"night_deferred","action":"shell","resources":["git push"]}\n' \
  >> "$NS/p/.opencode/logs/agents.jsonl"
OUT=$(python3 "$SCRIPTS/night_report.py" "$NS/p")
printf '%s' "$OUT" | grep -q 'отложено вручную' && printf '%s' "$OUT" | grep -q 'Отложенных действий в журнале: 1' \
  || fail "night_report: не собрал утро" "$OUT"

cp "$SCRIPTS/../template/.opencode/opencode-night" "$NS/p/.opencode/opencode-night"
mkdir -p "$NS/cfg/opencode/muagba-night/closed"; touch "$NS/cfg/opencode/muagba-night/closed/S1.json"
cat > "$NS/bin/opencode" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$MUAGBA_MODE" "$@" > "$FAKE_OUT"
SH
chmod +x "$NS/bin/opencode"
printf '{"date":"%s","tasks":["T001"],"allow_commands":[]}\n' "$(date +%F)" > "$NS/approved.json"
python3 "$SCRIPTS/preflight.py" --cwd "$NS/p" --night "$NS/approved.json" >/dev/null || fail "night-preflight: корректные согласования" ""
printf '{"date":"%s","tasks":["T001"],"role":"build","allow_commands":["git tag v5"]}\n' "$(date +%F)" > "$NS/bad.json"
if python3 "$SCRIPTS/preflight.py" --cwd "$NS/p" --night "$NS/bad.json" >/dev/null 2>&1; then
  fail "night-preflight: запрет сильнее согласования" ""
fi
if bash "$NS/p/.opencode/opencode-night" --approved "$NS/missing" >/dev/null 2>&1; then
  fail "opencode-night: пропущены отсутствующие согласования" ""
fi
FAKE_OUT="$NS/args" PATH="$NS/bin:$PATH" XDG_CONFIG_HOME="$NS/cfg" \
  bash "$NS/p/.opencode/opencode-night" --session S1 --approved "$NS/approved.json" >/dev/null
grep -q '^night$' "$NS/args" || fail "opencode-night: не выставил MUAGBA_MODE" "$(cat "$NS/args")"
grep -q -- '--standalone' "$NS/args" || fail "opencode-night: нет --standalone" "$(cat "$NS/args")"
grep -q -- '--session' "$NS/args" || fail "opencode-night: не передал --session" "$(cat "$NS/args")"
[ ! -f "$NS/cfg/opencode/muagba-night/closed/S1.json" ] || fail "opencode-night: не снял утреннюю пометку" ""
rm -rf "$NS"

# --- каркас в репозитории базы — не проект -------------------------------
# template/.opencode/protected-paths.txt — исходник для проектов; к самому
# каркасу в репозитории базы он не применяется. В проекте каталог с именем
# template — обычный, и его список действует.
TB=$(mktemp -d); mkdir -p "$TB/base/plugins/muagba-base/.claude-plugin" "$TB/base/template/.opencode" "$TB/proj/template/.opencode"
git -C "$TB/base" init -q; git -C "$TB/proj" init -q
printf '.opencode/night/settings.json\n' > "$TB/base/template/.opencode/protected-paths.txt"; cp "$TB/base/template/.opencode/protected-paths.txt" "$TB/proj/template/.opencode/"
tb() {  # <файл> → код хука защиты путей на правку
  printf '{"tool_name":"Edit","tool_input":{"file_path":"%s"},"cwd":"%s"}' "$1" "$(dirname "$1")" \
    | bash "$SCRIPTS/protect-paths.sh" >/dev/null 2>&1; echo $?
}
[ "$(tb "$TB/base/template/.opencode/night/settings.json")" = 0 ] || fail "каркас базы: правка template/ запрещена списком каркаса" ""
[ "$(tb "$TB/proj/template/.opencode/night/settings.json")" = 2 ] || fail "проект: каталог template вышел из-под защиты" ""
rm -rf "$TB"

# --- plugin-root: корень плагина вне сессии -------------------------------
# При установке github-источником локального пути в opencode.jsonc нет:
# плагин пишет фактический корень, и land/night-switch находят его из
# терминала. Устаревшая запись не принимается.
PR=$(mktemp -d); mkdir -p "$PR/.opencode" "$PR/fake/scripts"
printf '#!/usr/bin/env bash\n' > "$PR/fake/scripts/night_switch.py"
cp "$TEMPLATE/.opencode/plugin-root" "$PR/.opencode/plugin-root"; chmod +x "$PR/.opencode/plugin-root"
[ -z "$(cd "$PR" && ./.opencode/plugin-root)" ] || fail "plugin-root: пустой проект что-то нашёл" ""
printf '%s\n' "$PR/fake" > "$PR/.opencode/muagba-root"
[ "$(cd "$PR" && ./.opencode/plugin-root)" = "$PR/fake" ] || fail "plugin-root: записанный корень не найден" ""
printf '%s\n' "$PR/gone" > "$PR/.opencode/muagba-root"
[ -z "$(cd "$PR" && ./.opencode/plugin-root)" ] || fail "plugin-root: устаревший корень принят" ""
rm -rf "$PR"

# --- template_sync: файлы базы обновляются в проектах сами (ADR-0017) ------
# sync/ собран из текущего template/: иначе проекты получат не то, что в каркасе.
python3 "$SCRIPTS/template_sync.py" --check >/dev/null || fail "template_sync: sync/ не собран из template/" "$(python3 "$SCRIPTS/template_sync.py" --check)"
TS=$(mktemp -d); mkdir -p "$TS/.opencode"; git -C "$TS" init -q
REPO="$(cd "$SCRIPTS/.." && pwd)"
FIRST=$(git -C "$REPO" log --format=%H --reverse -- template/.opencode/check-frames.py | head -1)
git -C "$REPO" show "$FIRST:template/.opencode/check-frames.py" > "$TS/.opencode/check-frames.py"
printf '# Проект\n\n## Соглашения\n\n- своё правило\n' > "$TS/AGENTS.md"
ts() { printf '{"cwd":"%s"}' "$TS" | python3 "$SCRIPTS/template_sync.py" "$@"; }
OUT=$(ts)
cmp -s "$TS/.opencode/check-frames.py" "$SCRIPTS/../sync/files/.opencode/check-frames.py" \
  || fail "template_sync: старая версия механизма не обновлена" "$OUT"
grep -q 'своё правило' "$TS/AGENTS.md" && grep -q 'muagba:begin base-rules' "$TS/AGENTS.md" \
  || fail "template_sync: блок правил базы не добавлен или потеряно своё" "$(cat "$TS/AGENTS.md")"
[ ! -e "$TS/.opencode/opencode-night" ] || fail "template_sync: лаунчер создан в проекте без ночного режима" ""
printf '%s' "$OUT" | grep -q 'обновила файлы базы' || fail "template_sync: не сказал, что обновил" "$OUT"
[ -z "$(ts)" ] || fail "template_sync: повторный запуск той же версии не молчит" "$(ts)"
# Изменённое проектом не трогается.
echo '# моя правка' >> "$TS/.opencode/check-frames.py"; cp "$TS/.opencode/check-frames.py" "$TS/cf.mine"
OUT=$(ts --force)
cmp -s "$TS/.opencode/check-frames.py" "$TS/cf.mine" || fail "template_sync: затёрт изменённый проектом файл" ""
printf '%s' "$OUT" | grep -q 'check-frames.py — изменён в проекте' || fail "template_sync: конфликт не назван" "$OUT"
# Блок, правленный проектом, не трогается; несправленный, но устаревший — обновляется.
python3 - "$TS/AGENTS.md" <<'PY'
import sys; p=sys.argv[1]; s=open(p).read(); open(p,"w").write(s.replace("## Правила базы", "## Правила базы (моё)"))
PY
OUT=$(ts --force); grep -q 'Правила базы (моё)' "$TS/AGENTS.md" && printf '%s' "$OUT" | grep -q 'блок base-rules — правлен' \
  || fail "template_sync: правленый блок затёрт или конфликт не назван" "$OUT"
python3 - "$TS" <<'PY'
import hashlib, json, sys
root = sys.argv[1]; p = root + "/AGENTS.md"; s = open(p).read()
old = "## Правила базы (старое)\n"
b = s.index("\n", s.index("<!-- muagba:begin base-rules")) + 1; e = s.index("<!-- muagba:end base-rules -->")
open(p, "w").write(s[:b] + old + s[e:])
st = json.load(open(root + "/.opencode/muagba-sync.json"))
st["written"]["block:base-rules"] = hashlib.sha256(old.encode()).hexdigest()
json.dump(st, open(root + "/.opencode/muagba-sync.json", "w"))
PY
ts --force >/dev/null; grep -q 'Правила базы (старое)' "$TS/AGENTS.md" && fail "template_sync: блок, записанный базой, не обновлён" ""
# Ночной режим настроен — лаунчер появляется и исполняемый.
mkdir -p "$TS/.opencode/night"; echo '{}' > "$TS/.opencode/night/settings.json"; ts --force >/dev/null
[ -x "$TS/.opencode/opencode-night" ] || fail "template_sync: лаунчер не создан в проекте с ночным режимом" ""
# Двое разом (хук SessionStart и модуль tasks.tsx): блокировка, отчёт один, блок один.
TS2=$(mktemp -d); mkdir -p "$TS2/.opencode"; git -C "$TS2" init -q; printf '# Проект\n' > "$TS2/AGENTS.md"
ts2() { printf '{"cwd":"%s"}' "$TS2" | python3 "$SCRIPTS/template_sync.py"; }
ts2 > "$TS2/o1" & ts2 > "$TS2/o2" & wait
[ "$(cat "$TS2/o1" "$TS2/o2" | grep -c 'обновила файлы базы' || true)" = 1 ] \
  || fail "template_sync: два одновременных запуска — не один отчёт" "$(cat "$TS2/o1" "$TS2/o2")"
[ "$(grep -c 'muagba:begin base-rules' "$TS2/AGENTS.md")" = 1 ] || fail "template_sync: блок записан дважды" ""
git -C "$TS2" status --porcelain | grep -q lock && fail "template_sync: файл блокировки в проекте" ""
rm -rf "$TS2"
# Репозиторий самой базы не синхронизируется.
[ -z "$(printf '{"cwd":"%s"}' "$REPO" | python3 "$SCRIPTS/template_sync.py" --force)" ] || fail "template_sync: тронул репозиторий базы" ""
rm -rf "$TS"

# --- frame_lock: сторож по последствиям и окно «снять — применить — вернуть» --
FL=$(mktemp -d); mkdir -p "$FL/.opencode"; git -C "$FL" init -q
printf '# Проект\n\n- своё правило\n' > "$FL/AGENTS.md"
cp "$SCRIPTS/../sync/files/.opencode/check-frames.py" "$FL/.opencode/check-frames.py"
printf '{"cwd":"%s"}' "$FL" | python3 "$SCRIPTS/template_sync.py" >/dev/null
fg() { printf '{"cwd":"%s","tool_name":"Bash"}' "$FL" | python3 "$SCRIPTS/frame_lock.py" guard; }
fl() { python3 "$SCRIPTS/frame_lock.py" "$@" --cwd "$FL"; }
SYNCD="$SCRIPTS/../sync"
[ -z "$(fg)" ] || fail "frame_lock: сторож шумит на нетронутом проекте" "$(fg)"
[ ! -e "$(git -C "$FL" rev-parse --absolute-git-dir)/muagba-frame-window" ] || fail "frame_lock: окно обновления не закрыто после синхронизации" ""
# Правка агента в обход — любым путём — откатывается: и файл, и блок.
echo '# агент' >> "$FL/.opencode/check-frames.py"
python3 - "$FL/AGENTS.md" <<'PY2'
import sys; p=sys.argv[1]; s=open(p).read(); open(p,"w").write(s.replace("### Чего не делать", "### Можно всё"))
PY2
OUT=$(fg)
cmp -s "$FL/.opencode/check-frames.py" "$SYNCD/files/.opencode/check-frames.py" || fail "frame_lock: изменённый файл базы не возвращён" "$OUT"
grep -q 'Можно всё' "$FL/AGENTS.md" && fail "frame_lock: правленый блок базы не возвращён" "$OUT"
grep -q 'своё правило' "$FL/AGENTS.md" || fail "frame_lock: при возврате блока задето своё" ""
printf '%s' "$OUT" | grep -q '"decision": "block"' || fail "frame_lock: агенту не сказано, что правка откатана" "$OUT"
# Удалённые метки — блок возвращается; удалённый файл-механизм — тоже.
python3 - "$FL/AGENTS.md" <<'PY2'
import sys; p=sys.argv[1]; s=open(p).read(); open(p,"w").write(s[:s.index("<!-- muagba:begin")])
PY2
rm "$FL/.opencode/check-frames.py"; fg >/dev/null
grep -q 'muagba:end base-rules' "$FL/AGENTS.md" && [ -f "$FL/.opencode/check-frames.py" ] || fail "frame_lock: удалённое не возвращено" ""
# Окно обновления, чей процесс умер (kill -9), окном не считается.
printf '{"by":"sync","pid":999999999}' > "$(git -C "$FL" rev-parse --absolute-git-dir)/muagba-frame-window"
echo '# агент' >> "$FL/.opencode/check-frames.py"; fg >/dev/null
cmp -s "$FL/.opencode/check-frames.py" "$SYNCD/files/.opencode/check-frames.py" || fail "frame_lock: мёртвое окно обновления выключило сторожа" ""
# Окно закрывается и при сбое внутри обновления.
python3 - "$SCRIPTS" "$FL" <<'PY2'
import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import frame_lock as f
try:
    with f.update_window(Path(sys.argv[2])): raise RuntimeError
except RuntimeError: pass
assert f.window(Path(sys.argv[2])) is None, "окно осталось"
PY2
[ $? -eq 0 ] || fail "frame_lock: окно не закрыто после сбоя" ""
# Окно человека: сторож молчит; lock закрепляет правку за проектом.
fl unlock >/dev/null
echo '# человек' >> "$FL/.opencode/check-frames.py"; cp "$FL/.opencode/check-frames.py" "$FL/cf.human"
[ -z "$(fg)" ] && cmp -s "$FL/.opencode/check-frames.py" "$FL/cf.human" || fail "frame_lock: сторож тронул правку в окне человека" ""
OUT=$(printf '{"cwd":"%s"}' "$FL" | python3 "$SCRIPTS/template_sync.py" --force)
printf '%s' "$OUT" | grep -q 'не возвращена' || fail "frame_lock: синхронизация не предупредила об открытом окне" "$OUT"
fl lock | grep -q 'Закреплено' || fail "frame_lock: lock не закрепил правку человека" ""
fg >/dev/null; cmp -s "$FL/.opencode/check-frames.py" "$FL/cf.human" || fail "frame_lock: сторож откатил закреплённое за проектом" ""
OUT=$(printf '{"cwd":"%s"}' "$FL" | python3 "$SCRIPTS/template_sync.py" --force)
cmp -s "$FL/.opencode/check-frames.py" "$FL/cf.human" && printf '%s' "$OUT" | grep -q 'закреплён за проектом' \
  || fail "frame_lock: закреплённое перезаписано обновлением или не названо" "$OUT"
# Вернул новую версию на место — файл снова базы.
cp "$SYNCD/files/.opencode/check-frames.py" "$FL/.opencode/check-frames.py"
printf '{"cwd":"%s"}' "$FL" | python3 "$SCRIPTS/template_sync.py" --force >/dev/null
grep -q '"held"' "$FL/.opencode/muagba-sync.json" && fail "frame_lock: возвращённый файл остался закреплённым" ""
# База записала старую версию, проект её поменял, плагин уже новее — это
# конфликт для человека, не дело сторожа.
python3 - "$FL" <<'PY2'
import json, sys; p = sys.argv[1] + "/.opencode/muagba-sync.json"; st = json.load(open(p))
st["written"][".opencode/check-frames.py"] = "0" * 64; json.dump(st, open(p, "w"))
PY2
echo '# проект' >> "$FL/.opencode/check-frames.py"; cp "$FL/.opencode/check-frames.py" "$FL/cf.proj"
fg >/dev/null; cmp -s "$FL/.opencode/check-frames.py" "$FL/cf.proj" || fail "frame_lock: сторож откатил конфликтный файл, который база не писала" ""
# Снять блокировку агенту нельзя; посмотреть — можно.
fb() { printf '{"tool_input":{"command":%s},"cwd":"%s"}' "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$FL" \
  | bash "$SCRIPTS/guard-bash.sh" >/dev/null 2>&1; echo $?; }
[ "$(fb "python3 ~/.claude/plugins/x/scripts/frame_lock.py unlock")" = 2 ] || fail "frame_lock: агент снял блокировку" ""
[ "$(fb "python3 frame_lock.py status")" = 0 ] || fail "frame_lock: запрещён просмотр состояния" ""
# Репозиторий базы: template/ — исходник, сторож не трогает.
[ -z "$(printf '{"cwd":"%s"}' "$REPO" | python3 "$SCRIPTS/frame_lock.py" guard)" ] || fail "frame_lock: тронул репозиторий базы" ""
rm -rf "$FL"

# --- observe.compact: автосжатие задаёт проект ------------------------------
# В OpenCode окно берётся из модели; проект задаёт buffer и keep.tokens.
OC=$(mktemp -d); git -C "$OC" init -q
echo '{}' > "$OC/opencode.jsonc"
detail "$OC" observe.compact | grep -q 'не настроено' \
  || fail "observe.compact: умолчание принято за решение" "$(detail "$OC" observe.compact)"
echo '{"compaction": {"auto": true, "buffer": "15%"}}' > "$OC/opencode.jsonc"
detail "$OC" observe.compact | grep -q 'buffer=15%' \
  || fail "observe.compact: compaction из настроек не найдено" "$(detail "$OC" observe.compact)"
echo '{"compaction": {"auto": false}}' > "$OC/opencode.jsonc"
detail "$OC" observe.compact | grep -q 'выключено' \
  || fail "observe.compact: выключенное сжатие не замечено" "$(detail "$OC" observe.compact)"
echo '{"compaction": {"auto": true}}' > "$OC/opencode.jsonc"
detail "$OC" observe.compact | grep -q 'без buffer' \
  || fail "observe.compact: пустой compaction принят" "$(detail "$OC" observe.compact)"
rm -rf "$OC"
# Каркас ставит compaction сам.
grep -q '"compaction"' "$SCRIPTS/../template/opencode.jsonc" \
  || fail "каркас: нет compaction в opencode.jsonc" ""

# --- cycle.release: порядок выпуска ------------------------------------------
# Слот каркаса — красный; «релизов нет» с причиной — законный ответ.
RR=$(mktemp -d); mkdir -p "$RR/.opencode" "$RR/docs"; git -C "$RR" init -q
cp "$SCRIPTS/../template/docs/workflow.md" "$RR/docs/workflow.md"
detail "$RR" cycle.release | grep -q 'не заполнен' \
  || fail "cycle.release: слот каркаса принят за ответ" "$(detail "$RR" cycle.release)"
printf '# Цикл\n\n## Релизы\n\nРелизов нет: сервис разворачивается при мерже в main.\n' > "$RR/docs/workflow.md"
[ "$(verdict "$RR" cycle.release)" = "ok" ] \
  || fail "cycle.release: «релизов нет» с причиной отвергнут" "$(detail "$RR" cycle.release)"
rm -rf "$RR"

# --- уборка рабочих деревьев ------------------------------------------------
# Безопасная уборка разрешена правилами, опасная — запрет с причиной, не
# вопрос: у narta каждое удаление дерева ночью ждало человека до утра.
WD=$(mktemp -d); ( cd "$WD" && git init -q -b main && echo a > a && git add a \
  && git -c user.email=t@t -c user.name=t commit -qm a && git worktree add -q wt -b feat \
  && echo b > wt/b && git -C wt add b && git -C wt -c user.email=t@t -c user.name=t commit -qm b )
# `|| true`: разбор выходит с 1 на находке, а прогон идёт с pipefail — без
# этого `wd … | grep -q` падал бы и при найденном совпадении.
wd() { printf '%s' "$1" | python3 "$SCRIPTS/worktree_danger.py" "$WD" 2>&1 || true; }
[ -z "$(wd 'git worktree remove --force wt')" ] || fail "worktree: --force по чистому дереву запрещён" "$(wd 'git worktree remove --force wt')"
echo x > "$WD/wt/dirty"
wd 'git worktree remove --force wt' | grep -q 'незакоммиченной работой' \
  || fail "worktree: --force по грязному дереву пропущен" "$(wd 'git worktree remove --force wt')"
wd 'if true; then git worktree remove -f wt; fi' | grep -q 'незакоммиченной' \
  || fail "worktree: --force внутри if пропущен" ""
wd 'git branch -D feat' | grep -q 'нет ни в одной другой ветке' \
  || fail "worktree: -D неслитой ветки пропущен" "$(wd 'git branch -D feat')"
( cd "$WD" && git merge -q --ff-only feat )
[ -z "$(wd 'git branch -D feat')" ] || fail "worktree: -D слитой ветки запрещён" "$(wd 'git branch -D feat')"
wd 'rm -rf wt' | grep -q 'рабочему дереву' || fail "worktree: rm -rf по дереву пропущен" "$(wd 'rm -rf wt')"
[ -z "$(wd 'rm -rf build')" ] || fail "worktree: rm -rf обычного каталога принят за дерево" ""
[ -z "$(wd 'git worktree remove wt')" ] || fail "worktree: remove без --force запрещён — git сам откажет" ""
# Через guard-bash — запрет, а не вопрос.
printf '{"tool_input":{"command":"rm -rf wt"},"cwd":"%s"}' "$WD" \
  | CLAUDE_PROJECT_DIR="$WD" bash "$SCRIPTS/guard-bash.sh" >/dev/null 2>&1
[ $? -eq 2 ] || fail "guard-bash: rm -rf по дереву не запрещён" ""
rm -rf "$WD"

# --- check-codes: коды ответа сверяются с реестром (ADR-0019) ---------------
CC=$(mktemp -d); git init -q -b main "$CC"; mkdir -p "$CC/.opencode" "$CC/api"
cp "$TEMPLATE/.opencode/check-codes.py" "$CC/.opencode/"
cc() { (cd "$CC" && python3 .opencode/check-codes.py "$@" 2>&1) || true; }
ccc() { (cd "$CC" && python3 .opencode/check-codes.py "$@" >/dev/null 2>&1); echo $?; }
ccj() { python3 - "$CC/api/codes.json" "$1" <<'PY'
import json, sys
p, code = sys.argv[1], sys.argv[2]
d = json.load(open(p)); c = d["codes"]
exec(code)
json.dump(d, open(p, "w"))
PY
}
cgit() { git -C "$CC" add -A && git -C "$CC" -c user.email=t@t -c user.name=t commit -qm "$1"; }
[ "$(ccc)" = 0 ] || fail "check-codes: без конфига не no-op" "$(cc)"
echo '{"none": "только CLI"}' > "$CC/.opencode/response-codes.json"
[ "$(ccc)" = 0 ] || fail "check-codes: none не принят" "$(cc)"
cat > "$CC/.opencode/response-codes.json" <<'JSON'
{"registries": ["api/codes.json"],
 "usage": [{"files": ["api/**/*.py"], "pattern": "\"(/problems/[a-z0-9/-]+)\"", "exclude": ["api/gen.py"]},
           {"files": ["api/**/*.py"], "pattern": "Problem\\.([A-Z_]+)"}]}
JSON
printf 'r("/problems/not-found")\nr("/problems/old-thing")\n' > "$CC/api/views.py"
printf 'ALL = ["/problems/ghost"]\n' > "$CC/api/gen.py"
cgit init
cc adopt api/codes.json | grep -q 'unreviewed: 2' || fail "check-codes: adopt не внёс найденное" "$(cc adopt api/codes.json)"
[ "$(ccc)" = 0 ] || fail "check-codes: реестр, заведённый в ветке, с unreviewed — не зелёный" "$(cc)"
cgit adopt
cc --stats | grep -q '"hits": 2' || fail "check-codes: --stats не считает употребления" "$(cc --stats)"
echo 'r("/problems/brand-new")' >> "$CC/api/views.py"
cc | grep -q 'brand-new не записан' || fail "check-codes: код вне реестра не пойман" "$(cc)"
ccj 'c.append({"id": "/problems/brand-new", "state": "unreviewed"})'
cc | grep -q 'новый и unreviewed' || fail "check-codes: храповик unreviewed не держит новое" "$(cc)"
ccj 'c[-1].update({"state": "active"})'
cc | grep -q 'не заполнено class, meaning, client_action, added_by' || fail "check-codes: неполная запись не поймана" "$(cc)"
ccj 'c[-1].update({"class": "409", "meaning": "m", "client_action": "a", "added_by": "T1", "name": "BRAND_NEW"})'
[ "$(ccc)" = 0 ] || fail "check-codes: правильная новая запись не принята" "$(cc)"
echo 'r(Problem.BRAND_NEW)' >> "$CC/api/views.py"
[ "$(ccc)" = 0 ] || fail "check-codes: ссылка на элемент перечисления по name не узнана" "$(cc)"
cgit add
ccj 'd["codes"] = [e for e in c if e["id"] != "/problems/old-thing"]'
cc | grep -q 'old-thing удалён без выведения' || fail "check-codes: удаление без выведения не поймано" "$(cc)"
git -C "$CC" checkout -q -- api/codes.json
ccj '[e.update({"class": "410"}) for e in c if e["id"] == "/problems/brand-new"]'
cc | grep -q 'сменил класс 409 → 410' || fail "check-codes: смена класса не поймана" "$(cc)"
git -C "$CC" checkout -q -- api/codes.json
ccj 'c.append({"id": "/problems/brand-new", "class": "409", "meaning": "m", "client_action": "a", "state": "active", "added_by": "T2"})'
cc | grep -q 'id уже есть' || fail "check-codes: дубль id не пойман" "$(cc)"
git -C "$CC" checkout -q -- api/codes.json
ccj 'c.append({"id": "/problems/idle", "class": "400", "meaning": "m", "client_action": "a", "state": "active", "added_by": "T3"})'
cc | grep -q 'idle active, но нигде не употребляется' || fail "check-codes: мёртвая active-запись не поймана" "$(cc)"
git -C "$CC" checkout -q -- api/codes.json
ccj '[e.update({"class": "404", "meaning": "m", "client_action": "a", "added_by": "T0", "state": "deprecated", "replaced_by": "/problems/brand-new", "remove_after": "2000-01-01"}) for e in c if e["id"] == "/problems/old-thing"]'
cc | grep -q 'old-thing выведен до 2000-01-01, а ещё употребляется' || fail "check-codes: истёкший вывод в употреблении не пойман" "$(cc)"
cgit deprecate
sed -i '/old-thing/d' "$CC/api/views.py"
ccj 'd["codes"] = [e for e in c if e["id"] != "/problems/old-thing"]'
[ "$(ccc)" = 0 ] || fail "check-codes: удаление выведенной после срока не принято" "$(cc)"
cc | grep -q 'ghost' && fail "check-codes: exclude не исключил генерируемое" "$(cc)"
echo '{"registries": ["api/codes.json"], "usage": [{"files": ["*"], "pattern": "("}]}' > "$CC/.opencode/response-codes.json"
[ "$(ccc)" = 2 ] || fail "check-codes: битый шаблон не дал 2" "$(cc)"
rm -rf "$CC"

# --- проба check.codes ------------------------------------------------------
PC=$(mktemp -d); git init -q -b main "$PC"; mkdir -p "$PC/.opencode" "$PC/api"
[ "$(verdict "$PC" check.codes)" != ok ] || fail "check.codes: без решения не красная" "$(detail "$PC" check.codes)"
echo '{"none": "только CLI"}' > "$PC/.opencode/response-codes.json"
[ "$(verdict "$PC" check.codes)" = ok ] || fail "check.codes: none не принят" "$(detail "$PC" check.codes)"
echo '{"registries": ["api/codes.json"], "usage": [{"files": ["api/*.py"], "pattern": "\"(/problems/[a-z-]+)\""}]}' > "$PC/.opencode/response-codes.json"
echo '{"codes": []}' > "$PC/api/codes.json"
cp "$TEMPLATE/.opencode/check-codes.py" "$PC/.opencode/"
printf '#!/usr/bin/env bash\n# python3 .opencode/check-codes.py\n' > "$PC/.opencode/check.sh"
detail "$PC" check.codes | grep -q 'не вызывает' || fail "check.codes: вызов в комментарии засчитан" "$(detail "$PC" check.codes)"
echo 'python3 .opencode/check-codes.py || exit 1' >> "$PC/.opencode/check.sh"
detail "$PC" check.codes | grep -q 'не находит ни одного' || fail "check.codes: слепой шаблон не пойман" "$(detail "$PC" check.codes)"
echo 'r("/problems/not-found")' > "$PC/api/views.py"
[ "$(verdict "$PC" check.codes)" = ok ] || fail "check.codes: настроенный проект не зелёный" "$(detail "$PC" check.codes)"
rm -rf "$PC"

# --- task_pairs: пара задач по графу, файлам, миграциям, мерам -------------
TP=$(mktemp -d); git init -q -b main "$TP"; mkdir -p "$TP/.opencode"
cat > "$TP/tasks.md" <<'MD'
**Зависимости:** T001 → T002, T003 → T004–T005 → T006

- [ ] T001 схема
  Файлы: `db/migrations/0001.py`
- [ ] T002 API вопросов
  Файлы: `api/v1/__init__.py`, `api/questions.py`, `openapi.json`
  Заметка: для T003 и T006 — порядок видимость → архив → роль.
- [ ] T003 API обсуждения
  Файлы: `api/v1/__init__.py`, `api/discussion.py`, `openapi.json`
- [ ] T004 инструменты MCP
  Файлы: `mcp/tools_a.py`
  Мера: каталог MCP
- [ ] T005 ещё инструменты
  Файлы: `mcp/tools_b.py`
  Мера: каталог MCP
- [ ] T006 миграция и поле
  Файлы: `db/migrations/0002.py`, `core/entities.py`
- [ ] T007 вне графа, зависит от T002
  Файлы: `core/other.py`
- [ ] T008 вне графа
  Файлы: `core/entities.py`, `web/a.ts`
- [ ] T009 веб и уведомление
  Файлы: `web/b.ts`
  Сущность: Notification
- [ ] T010 веб и уведомление
  Файлы: `web/c.ts`
  Сущность: notification
- [ ] T011 без файлов
MD
tp() { python3 "$SCRIPTS/task_pairs.py" "$TP/tasks.md" "$1" "$2" --root "$TP" 2>&1 || true; }
tpc() { python3 "$SCRIPTS/task_pairs.py" "$TP/tasks.md" "$1" "$2" --root "$TP" >/dev/null 2>&1; echo $?; }
tp T002 T003 | grep -q 'общие файлы: api/v1/__init__.py, openapi.json' || fail "task_pairs: общий файл не замечен" "$(tp T002 T003)"
printf 'shared api/v1/__init__.py\nshared openapi.json\n' > "$TP/.opencode/pair-rules.txt"
[ "$(tpc T002 T003)" = 0 ] || fail "task_pairs: регистрация и генерируемое из shared не допущены" "$(tp T002 T003)"
tp T002 T003 | grep -q 'общее допустимое' || fail "task_pairs: допустимое общее не названо" "$(tp T002 T003)"
tp T001 T002 | grep -q 'связаны в графе' || fail "task_pairs: стрелка графа не учтена" "$(tp T001 T002)"
tp T001 T006 | grep -q 'связаны в графе' || fail "task_pairs: связь через цепочку не учтена" "$(tp T001 T006)"
tp T004 T005 | grep -q 'каталог mcp' || fail "task_pairs: диапазон уровня или общая мера не учтены" "$(tp T004 T005)"
tp T004 T005 | grep -q 'связаны в графе' && fail "task_pairs: задачи одного диапазона приняты за связанные" "$(tp T004 T005)"
tp T007 T002 | grep -q 'связаны в графе' || fail "task_pairs: «зависит от» не учтено" "$(tp T007 T002)"
tp T001 T008 | grep -q 'миграция' && fail "task_pairs: миграция одной задачи сочтена общей" "$(tp T001 T008)"
printf 'serial db/migrations/\n' >> "$TP/.opencode/pair-rules.txt"
[ "$(tpc T008 T006)" = 1 ] || fail "task_pairs: общий файл сущности не замечен" "$(tp T008 T006)"
printf -- '- [ ] T012 ещё миграция\n  Файлы: `db/migrations/0003.py`\n' >> "$TP/tasks.md"
tp T001 T012 | grep -q 'миграция' || fail "task_pairs: две миграции приняты за пару" "$(tp T001 T012)"
tp T009 T010 | grep -q 'сущность: notification' || fail "task_pairs: общая сущность не учтена" "$(tp T009 T010)"
tp T003 T011 | grep -q 'не объявлены файлы' || fail "task_pairs: задача без файлов принята" "$(tp T003 T011)"
[ "$(tpc T003 T099)" = 2 ] || fail "task_pairs: неизвестная задача не отвергнута" ""
# Больше двух: каждая пара; одна связь в графе — группа не допустима.
TP3=$(python3 "$SCRIPTS/task_pairs.py" "$TP/tasks.md" T002 T003 T001 --root "$TP" 2>&1); TC3=$?
[ $TC3 = 1 ] && printf '%s' "$TP3" | grep -q 'T002 ∥ T001: не пара: .*связаны в графе' \
  || fail "task_pairs: тройка со связью в графе не отвергнута" "$TC3 $TP3"
printf '%s' "$TP3" | grep -q 'T002 ∥ T003: ' || fail "task_pairs: в тройке не проверена каждая пара" "$TP3"
# Заметка «для T003 и T006» — не зависимость.
tp T002 T008 | grep -q 'связаны' && fail "task_pairs: упоминание в заметке принято за зависимость" "$(tp T002 T008)"
# Пробное слияние двух веток без дерева.
git -C "$TP" add -A; git -C "$TP" -c user.name=t -c user.email=t@t commit -qm base
for b in a b; do git -C "$TP" switch -q -c "t$b" main; printf '%s\n' "$b" > "$TP/shared.py"; printf '%s\n' "$b" > "$TP/own_$b.py"
  git -C "$TP" add -A; git -C "$TP" -c user.name=t -c user.email=t@t commit -qm "$b"; done
git -C "$TP" switch -q main
OUT=$(python3 "$SCRIPTS/task_pairs.py" merge ta tb --root "$TP" 2>&1); CODE=$?
[ $CODE = 1 ] && printf '%s' "$OUT" | grep -q 'конфликт в shared.py' || fail "task_pairs merge: конфликт не найден" "$CODE $OUT"
git -C "$TP" switch -q -c tc main; printf 'c\n' > "$TP/own_c.py"; git -C "$TP" add -A; git -C "$TP" -c user.name=t -c user.email=t@t commit -qm c; git -C "$TP" switch -q main
python3 "$SCRIPTS/task_pairs.py" merge ta tc --root "$TP" >/dev/null 2>&1 || fail "task_pairs merge: чистое слияние сочтено конфликтом" ""
rm -rf "$TP"

# --- task_pairs land: вливание пачкой вместо ходов координатора --------------
LD=$(mktemp -d); git -C "$LD" init -q -b main
# land creates its own commits while simulating merges and rebasing. Set the
# identity on the fixture so CI does not depend on the caller's Git settings.
git -C "$LD" config user.name "MUAGBA tests"
git -C "$LD" config user.email "muagba-tests@example.invalid"
lc() { git -C "$1" -c user.name=t -c user.email=t@t commit -qm "$2"; }
echo base > "$LD/shared.py"; git -C "$LD" add -A; lc "$LD" base; git -C "$LD" switch -q -c feat
for b in a b c d; do git -C "$LD" switch -q -c "l$b" feat; echo "$b" > "$LD/own_$b.py"
  case $b in c|d) echo "$b" > "$LD/shared.py";; esac; git -C "$LD" add -A; lc "$LD" "$b"; done
git -C "$LD" switch -q feat; git -C "$LD" worktree add -q "$LD-wtb" lb
BEFORE=$(git -C "$LD" rev-parse feat); BD=$(git -C "$LD" rev-parse ld)
ld() { python3 "$SCRIPTS/task_pairs.py" land feat la lb lc ld --root "$LD" "$@" 2>&1; }
OUT=$(ld --dry-run); CODE=$?
[ $CODE = 1 ] && printf '%s' "$OUT" | grep -q 'ld: конфликт в shared.py' \
  && printf '%s' "$OUT" | grep -q 'lb: перебазируется' \
  || fail "land --dry-run: план не учёл уже влитое" "$CODE $OUT"
[ "$(git -C "$LD" rev-parse feat)" = "$BEFORE" ] || fail "land --dry-run: ветка фичи сдвинута" ""
OUT=$(ld); CODE=$?
[ $CODE = 1 ] || fail "land: конфликт не дал код 1" "$CODE $OUT"
printf '%s' "$OUT" | grep -q 'lb: влита после rebase' || fail "land: обогнанная ветка не перебазирована" "$OUT"
printf '%s' "$OUT" | grep -q 'один прогон проверки' || fail "land: после rebase не сказано про прогон" "$OUT"
for f in own_a.py own_b.py own_c.py; do git -C "$LD" cat-file -e "feat:$f" 2>/dev/null || fail "land: $f не влит" "$OUT"; done
git -C "$LD" cat-file -e feat:own_d.py 2>/dev/null && fail "land: конфликтная ветка влита" "$OUT"
[ "$(git -C "$LD" rev-parse ld)" = "$BD" ] || fail "land: конфликтная ветка переписана" ""
[ -z "$(git -C "$LD" status --porcelain)" ] || fail "land: в дереве фичи остался мусор" "$(git -C "$LD" status --porcelain)"
[ "$(git -C "$LD" worktree list | wc -l)" = 2 ] || fail "land: временное дерево не убрано" "$(git -C "$LD" worktree list)"
OUT=$(python3 "$SCRIPTS/task_pairs.py" land feat la --root "$LD" 2>&1) && printf '%s' "$OUT" | grep -q 'la: уже в feat' \
  || fail "land: повторное вливание не распознано" "$OUT"
echo dirty >> "$LD/own_a.py"
python3 "$SCRIPTS/task_pairs.py" land feat ld --root "$LD" >/dev/null 2>&1; [ $? = 2 ] \
  || fail "land: грязное дерево фичи не остановило" ""
git -C "$LD" worktree remove "$LD-wtb"; rm -rf "$LD" "$LD-wtb"

# --- land --require-green (./.opencode/land) и ./.opencode/push-branch ----------
# Без подтверждения человека вливается только зелёное по проверкам проекта.
LG=$(mktemp -d); git -C "$LG" init -q -b main; echo base > "$LG/f"; git -C "$LG" add -A; lc "$LG" base
git -C "$LG" switch -q -c develop
for b in g r; do git -C "$LG" switch -q -c "w$b" develop; echo "$b" > "$LG/$b"; git -C "$LG" add -A; lc "$LG" "$b"; done
git -C "$LG" switch -q develop
echo "$(git -C "$LG" rev-parse wg^{tree}) SubagentStop 1" > "$LG/.git/muagba-gate-green"
lg() { python3 "$SCRIPTS/task_pairs.py" land "$@" --require-green --root "$LG" 2>&1; }
OUT=$(lg develop wg wr); CODE=$?
[ $CODE = 1 ] && printf '%s' "$OUT" | grep -q 'wg: влита' && printf '%s' "$OUT" | grep -q 'wr: не зелёная' \
  || fail "land --require-green: зелёная/не зелёная не различены" "$CODE $OUT"
git -C "$LG" cat-file -e develop:r 2>/dev/null && fail "land --require-green: влита не зелёная ветка" "$OUT"
echo "$(git -C "$LG" rev-parse wr^{tree}) SubagentStop 1" >> "$LG/.git/muagba-gate-green"
{ lg develop wr || true; } | grep -q 'нужен rebase' || fail "land --require-green: обогнанную перебазировал сам" "$(lg develop wr)"
printf '#!/bin/sh\necho "CI красный"; exit 1\n' > "$LG/.opencode-mc"; mkdir -p "$LG/.opencode"; mv "$LG/.opencode-mc" "$LG/.opencode/merge-check"; chmod +x "$LG/.opencode/merge-check"
git -C "$LG" switch -q -c wc develop; echo c > "$LG/c"; git -C "$LG" add c; lc "$LG" c; git -C "$LG" switch -q develop
echo "$(git -C "$LG" rev-parse wc^{tree}) SubagentStop 1" >> "$LG/.git/muagba-gate-green"
{ lg develop wc || true; } | grep -q 'merge-check: CI красный' || fail "land --require-green: .opencode/merge-check проекта не спрошен" "$(lg develop wc)"
# Очередь вливания: .opencode/land-ready проекта держит вливание, пока прогон идёт.
rm "$LG/.opencode/merge-check"
printf '#!/bin/sh\necho "прогон develop идёт"; exit 1\n' > "$LG/.opencode/land-ready"; chmod +x "$LG/.opencode/land-ready"
OUT=$(lg develop wc); [ $? = 3 ] && printf '%s' "$OUT" | grep -q 'очередь — прогон develop идёт' \
  || fail "land: .opencode/land-ready не удержал вливание" "$OUT"
git -C "$LG" cat-file -e develop:c 2>/dev/null && fail "land: влито при занятой очереди" ""
printf '#!/bin/sh\n[ "$1" = develop ] || exit 9\nexit 0\n' > "$LG/.opencode/land-ready"
OUT=$(lg develop wc); [ $? = 0 ] && git -C "$LG" cat-file -e develop:c 2>/dev/null \
  || fail "land: свободная очередь не пустила (или ветка не передана)" "$OUT"
rm "$LG/.opencode/land-ready"
OUT=$(lg main wg); [ $? = 2 ] && printf '%s' "$OUT" | grep -q 'основная ветка' || fail "land --require-green: влил в main" "$OUT"
# push-branch: своя ветка уходит, общая — нет.
PB=$(mktemp -d); git init -q --bare "$PB/o.git"; git -C "$LG" remote add origin "$PB/o.git"
cp "$(dirname "$SCRIPTS")/sync/files/.opencode/push-branch" "$PB/pb"
( cd "$LG" && git switch -q wg && bash "$PB/pb" >/dev/null 2>&1 ) || fail "push-branch: своя ветка не запушена" ""
git -C "$PB/o.git" rev-parse -q --verify wg >/dev/null || fail "push-branch: ветки нет в origin" ""
( cd "$LG" && git switch -q develop && bash "$PB/pb" >/dev/null 2>&1 ); [ $? = 2 ] || fail "push-branch: запушил develop" ""
( cd "$LG" && git switch -q wg && bash "$PB/pb" --force >/dev/null 2>&1 ); [ $? = 2 ] || fail "push-branch: принял аргументы" ""
rm -rf "$LG" "$PB"

# --- version_check: версия пакета и тег -------------------------------------
VC=$(mktemp -d); git -C "$VC" init -q
echo '{"name":"muagba-opencode","version":"1.0.0"}' > "$VC/package.json"
git -C "$VC" add -A; git -C "$VC" -c user.email=t@t -c user.name=t commit -qm r; git -C "$VC" tag v1.0.0
vc() { MUAGBA_PLUGIN_ROOT="$VC" python3 "$SCRIPTS/version_check.py"; }
[ -z "$(vc)" ] || fail "version_check: выпущенная версия вызвала предупреждение" "$(vc)"
echo x > "$VC/next"; git -C "$VC" add -A; git -C "$VC" -c user.email=t@t -c user.name=t commit -qm next
vc | grep -q 'не из тега v1.0.0' || fail "version_check: сборка не из тега не замечена" "$(vc)"
git -C "$VC" tag v2.0.0
vc | grep -q 'уже есть v2.0.0' || fail "version_check: новый тег не замечен" "$(vc)"
rm -rf "$VC"

# --- ожидание подтверждения и долгие команды --------------------------------
# Ночью вызов, ждущий человека, висел до утра, и журнал этого не отмечал.
AW=$(mktemp -d); mkdir -p "$AW/.opencode/logs"; git -C "$AW" init -q
aw() { printf '%s' "$1" | CLAUDE_PROJECT_DIR="$AW" bash "$SCRIPTS/log-wait.sh" >/dev/null 2>&1; }
aw "{\"hook_event_name\":\"PermissionRequest\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git push -u origin feat/x && gh pr create --title SECRETTEXT\"},\"cwd\":\"$AW\"}"
aw "{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"sleep 1\"},\"duration_ms\":1000,\"cwd\":\"$AW\"}"
aw "{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"uv run pytest\"},\"duration_ms\":90000,\"cwd\":\"$AW\"}"
J="$AW/.opencode/logs/agents.jsonl"
grep -q '"event": "wait".*"class": "git push+gh pr"' "$J" \
  || fail "журнал: ожидание подтверждения без класса составной команды" "$(cat "$J" 2>/dev/null)"
grep -q SECRETTEXT "$J" && fail "журнал: в ожидание попал текст команды" ""
grep -q '"event": "slow".*"class": "uv run".*"duration_ms": "90000"' "$J" \
  || fail "журнал: долгая команда не записана" "$(cat "$J")"
[ "$(grep -c '"event": "slow"' "$J")" = "1" ] || fail "журнал: быстрая команда записана как долгая" "$(cat "$J")"
rm -rf "$AW"

# --- preflight: что упрётся в подтверждение ---------------------------------
PF=$(mktemp -d); PH=$(mktemp -d); mkdir -p "$PF/.opencode/logs"; git -C "$PF" init -q
printf '.env\n' > "$PF/.opencode/protected-paths.txt"
cat > "$PF/opencode.jsonc" <<'JSON'
{
  "permissions": [
    { "action": "shell", "resource": "make *", "effect": "allow" },
    { "action": "shell", "resource": "git status *", "effect": "allow" },
    { "action": "shell", "resource": "git push *", "effect": "ask" },
    { "action": "shell", "resource": "git reset --hard *", "effect": "deny" }
  ]
}
JSON
cat > "$PF/cmds.txt" <<'TXT'
# комментарий не команда
git status --short
git status && rm notes.md
git reset --hard HEAD
cp .env.example .env
make build
git push origin feat/x
TXT
OUT=$(HOME="$PH" python3 "$SCRIPTS/preflight.py" "$PF/cmds.txt" --cwd "$PF" 2>&1); CODE=$?
pf() { printf '%s\n' "$OUT" | grep -q "^$1 *$2\$" || fail "preflight: «$2» — ждали $1" "$OUT"; }
pf 'пройдёт' 'git status --short'
pf 'СПРОСИТ' 'git status && rm notes.md'
pf 'ЗАПРЕТ' 'git reset --hard HEAD'
pf 'ЗАПРЕТ' 'cp .env.example .env'
pf 'пройдёт' 'make build'
# ask-правило сильнее соседнего allow — ради этого проверка и нужна.
pf 'СПРОСИТ' 'git push origin feat/x'
[ "$CODE" -eq 1 ] || fail "preflight: при застревающих командах код 1, вышел $CODE" ""
printf '%s' "$OUT" | grep -q 'упрётся в человека 4' || fail "preflight: неверный итог" "$OUT"
[ -s "$PF/.opencode/logs/agents.jsonl" ] && fail "preflight: синтетические вызовы писали журнал" "$(cat "$PF/.opencode/logs/agents.jsonl")"
rm -rf "$PF" "$PH"

# --- preflight: вопросы к человеку в спеках ---------------------------------
# Этап, упирающийся в неотвеченное, ночью встаёт в первый час (ADR-0014, 4–5).
PQ=$(mktemp -d); PQH=$(mktemp -d); mkdir -p "$PQ/specs/001-a" "$PQ/specs/002-b" "$PQ/specs/003-c"
printf -- '- **status:** draft\n\n## Открытые вопросы\n\n- В1. Кто владелец?\n- В2. Какой срок?\n\n## Решения по умолчанию\n\n- Д1. x\n  Спросить: да\n- Д2. y\n  Спросить: нет\n' > "$PQ/specs/001-a/spec.md"
# Пояснение и «вопросов нет: решены» — не вопросы. Ложное срабатывание на
# спеке narta, где владелец всё уже ответил.
printf -- '- **status:** active\n\n## Открытые вопросы\n\nРешает владелец; пока пункты есть, спека draft.\n\nОткрытых вопросов нет: В1–В4 владелец решил 25.09.\n' > "$PQ/specs/002-b/spec.md"
printf -- '- **status:** draft\n\n- R1. КОГДА а [ТРЕБУЕТ УТОЧНЕНИЯ: что]\n' > "$PQ/specs/003-c/spec.md"
OUT=$(HOME="$PQH" python3 "$SCRIPTS/preflight.py" /nonexistent --cwd "$PQ" 2>&1); CODE=$?
printf '%s' "$OUT" | grep -q '001-a: открытых 2, «Спросить: да» 1' \
  || fail "preflight: вопросы спеки не посчитаны" "$OUT"
printf '%s' "$OUT" | grep -q '002-b' && fail "preflight: «вопросов нет, решены» принято за вопросы" "$OUT"
printf '%s' "$OUT" | grep -q '003-c: пометок 1' || fail "preflight: пометка не найдена" "$OUT"
[ "$CODE" -eq 1 ] || fail "preflight: при вопросах в спеках код 1, вышел $CODE" ""
rm -rf "$PQ/specs/001-a" "$PQ/specs/003-c"
HOME="$PQH" python3 "$SCRIPTS/preflight.py" /nonexistent --cwd "$PQ" >/dev/null 2>&1 \
  || fail "preflight: без вопросов и без команд код не 0" ""
rm -rf "$PQ" "$PQH"

# --- preflight: где агент уже ждал ------------------------------------------
# Список был зелёным, а агент ночью склеил push и PR и простоял до утра:
# сверяем список с событиями wait журнала агентов по классу команды.
PW=$(mktemp -d); PWH=$(mktemp -d); mkdir -p "$PW/.opencode/logs"
git -C "$PW" init -q; git -C "$PW" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
printf '{"permissions":[{"action":"shell","resource":"git status *","effect":"allow"}]}' > "$PW/opencode.jsonc"
printf 'git status --short\n' > "$PW/cmds.txt"
python3 - "$PW/.opencode/logs/agents.jsonl" <<'PY'
import datetime, json, sys
now = datetime.datetime.now().replace(microsecond=0)
t = lambda **k: (now - datetime.timedelta(days=1) + datetime.timedelta(**k)).isoformat()
ev = [
    # ночная склейка: рядом работающий сабагент пишет в ту же сессию через 5 с —
    # это не конец ожидания; конец — следующий ход самого координатора
    {"ts": t(), "event": "wait", "session_id": "S", "agent_type": None, "tool": "Bash", "class": "git push+gh pr"},
    {"ts": t(seconds=5), "event": "SubagentStop", "session_id": "S", "agent_type": ""},
    {"ts": t(hours=2), "event": "turn", "session_id": "S", "agent_type": None},
    {"ts": t(hours=3), "event": "wait", "session_id": "S", "agent_type": None, "tool": "Bash", "class": "git status"},
    {"ts": t(hours=3, minutes=1), "event": "turn", "session_id": "S", "agent_type": None},
    {"ts": t(hours=4), "event": "wait", "session_id": "S", "agent_type": None, "tool": "AskUserQuestion", "class": "AskUserQuestion"},
    {"ts": (now - datetime.timedelta(days=20)).isoformat(), "event": "wait", "session_id": "S", "agent_type": None, "tool": "Bash", "class": "make"},
]
open(sys.argv[1], "w").write("".join(json.dumps(e) + "\n" for e in ev))
PY
OUT=$(HOME="$PWH" python3 "$SCRIPTS/preflight.py" "$PW/cmds.txt" --cwd "$PW" 2>&1); CODE=$?
printf '%s' "$OUT" | grep -q 'НЕТ В СПИСКЕ git push+gh pr — 1 раз, ждал 2 ч 0 мин' \
  || fail "preflight: ночная склейка не найдена или ожидание посчитано до события сабагента" "$OUT"
printf '%s' "$OUT" | grep -q 'в списке     git status — 1 раз' || fail "preflight: команда из списка не узнана" "$OUT"
printf '%s' "$OUT" | grep -q 'make' && fail "preflight: ожидание старше окна попало в вывод" "$OUT"
printf '%s' "$OUT" | grep -q 'Вопросов человеку за 7 дн.: 1' || fail "preflight: вопросы человеку не посчитаны" "$OUT"
[ "$CODE" -eq 1 ] || fail "preflight: при ожидании вне списка код 1, вышел $CODE" "$OUT"
OUT=$(MUAGBA_PREFLIGHT_DAYS=30 HOME="$PWH" python3 "$SCRIPTS/preflight.py" "$PW/cmds.txt" --cwd "$PW" 2>&1)
printf '%s' "$OUT" | grep -q 'НЕТ В СПИСКЕ make' || fail "preflight: окно MUAGBA_PREFLIGHT_DAYS не действует" "$OUT"
# Из рабочего дерева журнал берётся в основном checkout'е: туда его пишет log_event.
git -C "$PW" worktree add -q "$PW/wt" 2>/dev/null
mkdir -p "$PW/wt/.opencode"; cp "$PW/opencode.jsonc" "$PW/wt/opencode.jsonc"
OUT=$(HOME="$PWH" python3 "$SCRIPTS/preflight.py" "$PW/cmds.txt" --cwd "$PW/wt" 2>&1)
printf '%s' "$OUT" | grep -q 'git push+gh pr' || fail "preflight: из рабочего дерева журнал не найден" "$OUT"
# Всё ожидавшее — в списке и проходит: код 0.
printf 'git status --short\ngit push origin x && gh pr create\n' > "$PW/cmds2.txt"
cat > "$PW/opencode.jsonc" <<'JSON'
{"permissions":[
  {"action":"shell","resource":"git status *","effect":"allow"},
  {"action":"shell","resource":"git push *","effect":"allow"},
  {"action":"shell","resource":"gh pr *","effect":"allow"}
]}
JSON
HOME="$PWH" python3 "$SCRIPTS/preflight.py" "$PW/cmds2.txt" --cwd "$PW" >/dev/null 2>&1 \
  || fail "preflight: всё ожидавшее в списке и проходит, а код не 0" "$(HOME="$PWH" python3 "$SCRIPTS/preflight.py" "$PW/cmds2.txt" --cwd "$PW" 2>&1)"
rm -rf "$PW" "$PWH"

# --- observe.journal: журнал сессии включён и не роняет docsys -------------
OJ=$(mktemp -d); mkdir -p "$OJ/.opencode"; git -C "$OJ" init -q
detail "$OJ" observe.journal | grep -q 'журнал сессии выключен' \
  || fail "observe.journal: выключенный журнал не замечен" "$(detail "$OJ" observe.journal)"
mkdir -p "$OJ/docs/journal"
[ "$(verdict "$OJ" observe.journal)" = "ok" ] \
  || fail "observe.journal: проект без docsys не должен краснеть" "$(detail "$OJ" observe.journal)"
echo '{"exclude": ["docs/INDEX.md"]}' > "$OJ/.opencode/doc-config.json"
detail "$OJ" observe.journal | grep -q 'frontmatter' \
  || fail "observe.journal: docsys проверяет журнал, а проба молчит" "$(detail "$OJ" observe.journal)"
echo '{"exclude": ["docs/INDEX.md", "docs/journal/**"]}' > "$OJ/.opencode/doc-config.json"
[ "$(verdict "$OJ" observe.journal)" = "ok" ] \
  || fail "observe.journal: исключение docs/journal/** не засчитано" "$(detail "$OJ" observe.journal)"
rm -rf "$OJ"

# --- journal_watch: журнал сессии через сжатие контекста ---------------------
# Агент сам /compact не вызывает — сжимает Claude Code. Хук напоминает
# записать журнал заранее, сохраняет выжимку сжатия и возвращает журнал после.
JW=$(mktemp -d); mkdir -p "$JW/p" "$JW/s"
jw_usage() {  # <токены> → transcript с одним ответом модели такого размера
  printf '{"type":"assistant","message":{"usage":{"input_tokens":1,"cache_read_input_tokens":%d,"cache_creation_input_tokens":0}}}\n' \
    "$(( $1 - 1 ))" > "$JW/t.jsonl"
}
jw() {  # <режим> [лишние поля JSON] → stdout хука
  printf '{"session_id":"s1","cwd":"%s","transcript_path":"%s","scratchpad_dir":"%s"%s}' \
    "$JW/p" "$JW/t.jsonl" "$JW/s" "${2:-}" \
    | env -u CLAUDE_CODE_AUTO_COMPACT_WINDOW HOME="$JW/home" MUAGBA_JOURNAL_EVERY=100000 \
      python3 "$SCRIPTS/journal_watch.py" "$1"
}
# Пользовательские настройки машины — не часть теста: окно в них сменило бы порог.
mkdir -p "$JW/home"
# Нет docs/journal/ — хук молчит при любом росте.
jw_usage 50000; jw tick >/dev/null; jw_usage 900000
[ -z "$(jw tick)" ] || fail "journal_watch: говорит в проекте без docs/journal/" ""
[ -z "$(jw reinject)" ] || fail "journal_watch: reinject в проекте без docs/journal/" ""
rm -f "$JW/s/"*

mkdir -p "$JW/p/docs/journal"; echo x > "$JW/p/docs/journal/2026-01-01.md"
jw_usage 50000; [ -z "$(jw tick)" ] || fail "journal_watch: напомнил на первом вызове" ""
jw_usage 120000; [ -z "$(jw tick)" ] || fail "journal_watch: напомнил до порога" "рост 70K при пороге 100K"
jw_usage 160000
jw tick | grep -q '"additionalContext".*docs/journal/2026-01-01.md' \
  || fail "journal_watch: не напомнил за порогом" "$(jw_usage 160000; jw tick)"
jw_usage 165000; [ -z "$(jw tick)" ] || fail "journal_watch: напоминает на каждый вызов" ""
jw_usage 190000; jw tick | grep -q additionalContext \
  || fail "journal_watch: проигнорированное напоминание не повторено" ""
# Журнал записан — отсчёт заново: следующий рост меряется от этой точки.
touch -d '+1 min' "$JW/p/docs/journal/2026-01-01.md"
jw_usage 200000; [ -z "$(jw tick)" ] || fail "journal_watch: запись журнала не сбросила отсчёт" ""
jw_usage 280000; [ -z "$(jw tick)" ] || fail "journal_watch: отсчёт не от записи журнала" "рост 80K"
# Сжатие: контекст упал ниже отметки — отсчёт от нового размера.
jw_usage 40000; jw tick >/dev/null
jw_usage 130000; [ -z "$(jw tick)" ] || fail "journal_watch: сжатие не сбросило отсчёт" "рост 90K"
# И обратная сторона: без сброса отметка осталась бы на 200K, и рост от
# сжатого контекста не замечался бы, пока не перерастёт старую отметку.
jw_usage 150000; jw tick | grep -q additionalContext \
  || fail "journal_watch: рост после сжатия меряется от старой отметки" "рост 110K от 40K"
# Сабагент журнал сессии не ведёт.
jw_usage 900000
[ -z "$(jw tick ',"agent_id":"a1"')" ] || fail "journal_watch: напомнил сабагенту" ""

# Окно задано — напоминание на 75% окна, даже если рост до порога не дошёл.
# При окне 300K и записи на ~190K остальное до сжатия жило бы только в выжимке.
rm -f "$JW/s/"*; mkdir -p "$JW/p/.opencode"
echo '{"autoCompactWindow": 300000}' > "$JW/p/.opencode/settings.json"
jw_usage 40000; jw tick >/dev/null
touch -d '+2 min' "$JW/p/docs/journal/2026-01-01.md"
jw_usage 190000; jw tick >/dev/null   # запись журнала на 190K — отметка
jw_usage 220000; [ -z "$(jw tick)" ] || fail "journal_watch: напомнил до 75% окна" "220K из 300K"
jw_usage 226000; jw tick | grep -q 'из окна автосжатия 300K' \
  || fail "journal_watch: не напомнил на 75% окна" "$(jw_usage 226000; jw tick)"
jw_usage 230000; [ -z "$(jw tick)" ] || fail "journal_watch: у окна напоминает на каждый вызов" ""
# Повтор — раз в четверть остатка до окна (≈18K), а не четверть порога роста.
jw_usage 246000; jw tick | grep -q 'из окна' \
  || fail "journal_watch: у окна повтор не успевает до сжатия" ""
# Записал за порогом — у окна больше не напоминает.
touch -d '+3 min' "$JW/p/docs/journal/2026-01-01.md"
jw_usage 250000; [ -z "$(jw tick)" ] || fail "journal_watch: запись у окна не засчитана" ""
jw_usage 280000; [ -z "$(jw tick)" ] || fail "journal_watch: напомнил после записи у окна" ""
# Переменная окружения сильнее настройки — как у Claude Code.
rm -f "$JW/s/"*; jw_usage 10000; jw tick >/dev/null
echo '{"autoCompactWindow": 300000, "env": {"CLAUDE_CODE_AUTO_COMPACT_WINDOW": "100000"}}' > "$JW/p/.opencode/settings.json"
jw_usage 80000; jw tick | grep -q 'из окна автосжатия 100K' \
  || fail "journal_watch: переменная окна не перебила настройку" "$(jw_usage 80000; jw tick)"
# Окно в пользовательских настройках тоже окно.
rm -f "$JW/s/"* "$JW/p/.opencode/settings.json"; jw_usage 10000; jw tick >/dev/null
mkdir -p "$JW/home/.opencode"; echo '{"autoCompactWindow": 100000}' > "$JW/home/.opencode/settings.json"
jw_usage 80000; jw tick | grep -q 'из окна автосжатия 100K' \
  || fail "journal_watch: окно из пользовательских настроек не прочитано" ""

jw postcompact ',"trigger":"auto","compact_summary":"ВЫЖИМКА-42"'
grep -rqs 'ВЫЖИМКА-42' "$JW/p/.opencode/logs/compact/" \
  || fail "journal_watch: выжимка сжатия не сохранена" "$(ls -R "$JW/p/docs/journal")"
jw reinject | grep -q 'docs/journal/2026-01-01.md' \
  || fail "journal_watch: после сжатия не назван журнал" "$(jw reinject)"
rm -rf "$JW"

# --- единый модуль проверки публикации --------------------------------------
# В CI его тесты уже выполняет pytest, поэтому --hooks-only их пропускает.
if [ "${1:-}" != --hooks-only ]; then
  OUT=$(PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s "$SCRIPTS" -p 'test_branch_policy.py' -q 2>&1) \
    || fail "branch_policy: тесты проверки публикации красные" "$OUT"
fi

# --- guards_switch: человек снимает и возвращает ограничения агентов -------
# Пометка действует только в выбранном дереве.
GW=$(mktemp -d); mkdir -p "$GW/p/.opencode"
printf 'secret.txt\n' > "$GW/p/.opencode/protected-paths.txt"
printf '#!/usr/bin/env bash\ntouch "$(dirname "$0")/ran"; exit 1\n' > "$GW/p/.opencode/check.sh"; chmod +x "$GW/p/.opencode/check.sh"
( cd "$GW/p" && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm x \
  && git worktree add -q ../w -b gw 2>/dev/null )
gw_bash() { printf '{"tool_input":{"command":%s},"cwd":"%s"}' "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$GW/p" \
  | bash "$SCRIPTS/guard-bash.sh" >/dev/null 2>&1; echo $?; }
gw_write() { printf '{"tool_input":{"file_path":"%s/p/secret.txt"},"cwd":"%s/p"}' "$GW" "$GW" \
  | bash "$SCRIPTS/protect-paths.sh" >/dev/null 2>&1; echo $?; }
gw_gate() { rm -f "$GW/p/.opencode/ran"
  printf '{"hook_event_name":"Stop","cwd":"%s/p"}' "$GW" | MUAGBA_GATE_ALWAYS=1 bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1
  [ -f "$GW/p/.opencode/ran" ] && echo ran || echo skipped; }
gw_notice() { printf '{"cwd":"%s/w"}' "$GW" | python3 "$SCRIPTS/guards_switch.py" notice; }
gw_mark() { [ -f "$GW/p/.git/muagba-guards-off" ] && echo yes || echo no; }
gw_off() { python3 "$SCRIPTS/guards_switch.py" off --cwd "$1" >/dev/null; }
gw_on() { python3 "$SCRIPTS/guards_switch.py" on --cwd "$1" >/dev/null; }

for c in "./.opencode/guards off" "bash .opencode/guards off" "python3 $SCRIPTS/guards_switch.py off" \
         "touch .git/muagba-guards-off"; do
  [ "$(gw_bash "$c")" = 2 ] || fail "guards: агент снял ограничения" "$c"
done
for c in "./.opencode/guards status" "./.opencode/guards on"; do
  [ "$(gw_bash "$c")" = 0 ] || fail "guards: агенту запрещено безвредное" "$c"
done
[ "$(gw_write)" = 2 ] && [ "$(gw_bash "git push --force origin x")" = 2 ] && [ "$(gw_gate)" = ran ] \
  && [ -z "$(gw_notice)" ] || fail "guards: до выключения ограничения не действуют" ""

gw_off "$GW/p"
[ "$(gw_mark)" = yes ] || fail "guards: off не поставил пометку" ""
[ "$(gw_write)" = 0 ] || fail "guards: защита путей не замолчала" ""
[ "$(gw_bash "git push --force origin x")" = 0 ] || fail "guards: guard-bash не замолчал" ""
[ "$(gw_gate)" = skipped ] || fail "guards: гейт гонял проверку при снятых ограничениях" ""
printf '{"cwd":"%s/p"}' "$GW" | python3 "$SCRIPTS/frame_lock.py" guard >/dev/null || fail "guards: сторож файлов базы упал" ""
[ -z "$(gw_notice)" ] || fail "guards: соседнее дерево унаследовало off" ""
gw_off "$GW/w"
gw_notice | grep -q 'сняты' || fail "guards: сессия в рабочем дереве не предупреждена" "$(gw_notice)"
python3 "$SCRIPTS/guards_switch.py" off --cwd "$GW/w" | grep -q 'уже сняты' \
  || fail "guards: повторный off не узнал пометку из рабочего дерева" ""

gw_on "$GW/w"
[ "$(gw_mark)" = yes ] || fail "guards: соседнее дерево изменило основное" ""
gw_on "$GW/p"
[ "$(gw_mark)" = no ] || fail "guards: on не снял пометку" ""
[ "$(gw_write)" = 2 ] && [ "$(gw_gate)" = ran ] && [ -z "$(gw_notice)" ] \
  || fail "guards: после on ограничения не вернулись" ""
# Вне git — пометка в .opencode проекта.
NG=$(mktemp -d)
gw_off "$NG" && [ -f "$NG/.opencode/muagba-guards-off" ] \
  && gw_on "$NG" && [ ! -f "$NG/.opencode/muagba-guards-off" ] \
  || fail "guards: вне git не работает" ""
rm -rf "$GW" "$NG"

# --- worktree_include: .env в дерево, заведённое git worktree add --------------
# Claude Code копирует .worktreeinclude только в свои деревья. У narta (17.11)
# дерево от `git worktree add` осталось без .env, гейт краснел ~12 ходов, а
# копию агенту запрещала защита .env. Теперь её кладёт база.
WI=$(mktemp -d); git -C "$WI" init -q
mkdir -p "$WI/.opencode/logs"
printf '.env\n.opencode/worktrees/\n.opencode/logs/\n' > "$WI/.gitignore"
printf '.env\n' > "$WI/.worktreeinclude"
printf '.env\n' > "$WI/.opencode/protected-paths.txt"
cat > "$WI/.opencode/check.sh" <<'SH'
#!/usr/bin/env bash
[ -f .env ] || { echo "нет .env"; exit 1; }
SH
chmod +x "$WI/.opencode/check.sh"
git -C "$WI" add -A; git -C "$WI" -c user.name=t -c user.email=t@t commit -qm init
printf 'SECRET=1\n' > "$WI/.env"
wadd() { git -C "$WI" worktree add -q "$WI/.opencode/worktrees/$1" -b "$1" 2>/dev/null; }
whook() {  # <команда> → stdout хука
  printf '{"tool_name":"Bash","tool_input":{"command":%s},"cwd":"%s"}' \
    "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$WI" \
    | python3 "$SCRIPTS/worktree_include.py" hook
}
wadd t1; mkdir -p "$WI/.opencode/worktrees/own"; wadd own; wadd unused
printf 'MINE=1\n' > "$WI/.opencode/worktrees/own/.env"
OUT=$(whook "git worktree add .opencode/worktrees/t1 -b t1")
cmp -s "$WI/.env" "$WI/.opencode/worktrees/t1/.env" \
  || fail "worktree_include: после git worktree add .env в дерево не положен" "$OUT"
printf '%s' "$OUT" | grep -q 'additionalContext' \
  || fail "worktree_include: агенту не сказано, что положено" "$OUT"
printf '%s' "$OUT" | grep -q 'SECRET' \
  && fail "worktree_include: содержимое .env напечатано" "$OUT"
grep -q 'MINE=1' "$WI/.opencode/worktrees/own/.env" \
  || fail "worktree_include: свой .env дерева затёрт" ""
[ ! -e "$WI/.opencode/worktrees/unused/.env" ] \
  || fail "worktree_include: секрет попал в соседнее дерево" ""
# Два одноимённых дерева: относительный путь зависит от cd и git -C.
mkdir "$WI/folder"
git -C "$WI" worktree add --detach -q task
(cd "$WI/folder" && git worktree add --detach -q task)
git -C "$WI/folder" worktree add --detach -q second
for tree in task folder/task folder/second; do
  printf '#!/bin/sh\ntouch prepared\n' > "$WI/$tree/.opencode/worktree-setup"
  chmod +x "$WI/$tree/.opencode/worktree-setup"
done
CDPATH= whook 'cd folder && git worktree add --detach -q task' >/dev/null
whook 'git -C folder worktree add --detach -q second' >/dev/null
whook 'false || cd folder; git worktree add --detach -q task' >/dev/null
printf '{"tool_input":{"command":"git worktree add task"},"tool_response":{"exit_code":128},"cwd":"%s"}' "$WI" \
  | python3 "$SCRIPTS/worktree_include.py" hook >/dev/null
[ ! -e "$WI/task/.env" ] && [ ! -e "$WI/task/prepared" ] \
  || fail "worktree_include: подготовлено одноимённое неиспользуемое дерево" ""
for tree in folder/task folder/second; do
  cmp -s "$WI/.env" "$WI/$tree/.env" && [ -f "$WI/$tree/prepared" ] \
    || fail "worktree_include: не подготовлено целевое дерево $tree" ""
done
# В неоднозначном cd нельзя угадывать каталог по исходному cwd.
mkdir -p "$WI/sub/folder"
ln -s sub/folder "$WI/alias"
git -C "$WI" worktree add --detach -q folder/cdpath
git -C "$WI" worktree add --detach -q sub/logical
for tree in folder/cdpath sub/logical; do
  cp -p "$WI/task/.opencode/worktree-setup" "$WI/$tree/.opencode/worktree-setup"
done
(cd "$WI" && CDPATH="$WI/sub" cd folder >/dev/null && git worktree add --detach -q cdpath)
(unset CDPATH; cd "$WI" && cd -L alias/.. && git worktree add --detach -q logical)
CDPATH="$WI/sub" whook 'cd folder && git worktree add --detach -q cdpath' >/dev/null
CDPATH= whook 'cd alias/.. && git worktree add --detach -q logical' >/dev/null
for tree in folder/cdpath sub/logical; do
  [ ! -e "$WI/$tree/.env" ] && [ ! -e "$WI/$tree/prepared" ] \
    || fail "worktree_include: неоднозначный cd подготовил чужое дерево $tree" ""
done
for tree in sub/folder/cdpath logical; do
  [ -f "$WI/$tree/.git" ] && [ ! -e "$WI/$tree/.env" ] \
    || fail "worktree_include: подготовка $tree не отложена" ""
  python3 "$SCRIPTS/worktree_include.py" env "$WI/$tree" "$WI"
  cmp -s "$WI/.env" "$WI/$tree/.env" || fail "worktree_include: нет копии при открытии $tree" ""
done
rm "$WI/.opencode/worktrees/t1/.env"
[ -z "$(whook "git status")" ] && [ ! -e "$WI/.opencode/worktrees/t1/.env" ] \
  || fail "worktree_include: сработал не на git worktree add" ""

# Гейт: дерево без .env наполняется до проверки, и проверка зелёная.
printf '{"hook_event_name":"Stop","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' \
  "$WI/.opencode/worktrees/t1" | CLAUDE_PROJECT_DIR="$WI" bash "$SCRIPTS/gate-check.sh" >/dev/null 2>&1 \
  || fail "worktree_include: гейт не доложил .env и покраснел" ""
cmp -s "$WI/.env" "$WI/.opencode/worktrees/t1/.env" \
  || fail "worktree_include: гейт не положил .env в дерево" ""

# guard-bash: cp .env в дерево — отказ с подсказкой, а файл кладёт база.
wadd t2
GOUT=$(printf '{"tool_input":{"command":"cp %s/.env .opencode/worktrees/t2/.env"},"cwd":"%s"}' "$WI" "$WI" \
  | bash "$SCRIPTS/guard-bash.sh" 2>&1); GCODE=$?
[ "$GCODE" -eq 2 ] || fail "worktree_include: guard-bash пропустил запись .env" "$GOUT"
printf '%s' "$GOUT" | grep -q 'копировать не нужно' \
  || fail "worktree_include: отказ guard-bash без подсказки" "$GOUT"
cmp -s "$WI/.env" "$WI/.opencode/worktrees/t2/.env" \
  || fail "worktree_include: guard-bash не положил .env в дерево" "$GOUT"
# А правка .env основного checkout'а — обычный отказ.
GOUT=$(printf '{"tool_input":{"command":"echo X=1 >> .env"},"cwd":"%s"}' "$WI" \
  | bash "$SCRIPTS/guard-bash.sh" 2>&1)
printf '%s' "$GOUT" | grep -q 'правит человек' \
  || fail "worktree_include: правка .env основного checkout'а не отказана как прежде" "$GOUT"

# Без .worktreeinclude — не наполнять постороннее дерево; в целевом готовить .env.
rm "$WI/.worktreeinclude"; rm "$WI/.opencode/worktrees/t1/.env"
[ -z "$(whook "git worktree add x")" ] && [ ! -e "$WI/.opencode/worktrees/t1/.env" ] \
  || fail "worktree_include: без .worktreeinclude затронуто чужое дерево" ""
OUT=$(whook "git worktree add -b t1 .opencode/worktrees/t1")
cmp -s "$WI/.env" "$WI/.opencode/worktrees/t1/.env" \
  || fail "worktree_include: без .worktreeinclude нет .env в целевом дереве" "$OUT"
rm -rf "$WI"

# --- worktree-setup: подготовка дерева скриптом проекта ------------------------
# У наставника (26.11) в свежих деревьях не было node_modules, быстрая часть
# краснела на tsc, и npm ci вписывали в каждое задание. Скрипт проекта
# запускает база: после git worktree add и гейтом перед проверкой.
WS=$(mktemp -d); git -C "$WS" init -q
mkdir -p "$WS/.opencode/logs"
printf '.env\ndeps/\n.opencode/worktrees/\n.opencode/logs/\n' > "$WS/.gitignore"
cp "$SCRIPTS/../template/.opencode/worktree-setup" "$WS/.opencode/worktree-setup"
cat >> "$WS/.opencode/worktree-setup" <<'SH'
[ -d deps ] || { mkdir deps; echo x >> "$MUAGBA_WORKTREE/deps/installs"; echo "поставлено"; }
SH
chmod +x "$WS/.opencode/worktree-setup"
cat > "$WS/.opencode/check.sh" <<'SH'
#!/usr/bin/env bash
[ -d deps ] || { echo "нет зависимостей"; exit 1; }
[ -f .env ] || { echo "нет .env"; exit 1; }
SH
chmod +x "$WS/.opencode/check.sh"
git -C "$WS" add -A; git -C "$WS" -c user.name=t -c user.email=t@t commit -qm init
printf 'SECRET=1\n' > "$WS/.env"
sadd() { git -C "$WS" worktree add -q "$WS/.opencode/worktrees/$1" -b "$1" 2>/dev/null; }
shook() {
  printf '{"tool_name":"Bash","tool_input":{"command":"git worktree add .opencode/worktrees/s1"},"cwd":"%s"}' "$WS" \
    | python3 "$SCRIPTS/worktree_include.py" hook
}
sgate() {  # <дерево> → код гейта; вывод в $SGOUT
  SGOUT=$(printf '{"hook_event_name":"Stop","last_assistant_message":"Готово.","cwd":"%s","session_id":"s"}' \
    "$WS/.opencode/worktrees/$1" | MUAGBA_GATE_ALWAYS=1 CLAUDE_PROJECT_DIR="$WS" bash "$SCRIPTS/gate-check.sh" 2>&1)
}
# Старое дерево хук не трогает: оно заведено не сейчас.
sadd old; touch -d '-20 minutes' "$WS/.opencode/worktrees/old/.git"
sadd s1
OUT=$(shook)
[ -d "$WS/.opencode/worktrees/s1/deps" ] && cmp -s "$WS/.env" "$WS/.opencode/worktrees/s1/.env" \
  || fail "worktree-setup: хук после git worktree add не подготовил дерево" "$OUT"
printf '%s' "$OUT" | grep -q 'worktree-setup' \
  || fail "worktree-setup: агенту не сказано, что дерево подготовлено" "$OUT"
printf '%s' "$OUT" | grep -q 'SECRET' && fail "worktree-setup: содержимое .env напечатано" "$OUT"
[ ! -e "$WS/.opencode/worktrees/old/deps" ] \
  || fail "worktree-setup: хук готовил старое дерево" "$OUT"
# Дерево, которое хук не видел, готовит гейт — и проверка зелёная.
sadd s2
sgate s2 || fail "worktree-setup: гейт не подготовил дерево и покраснел" "$SGOUT"
# Идемпотентность: повторные прогоны не ставят заново.
sgate s2; sgate s1
[ "$(wc -l < "$WS/.opencode/worktrees/s2/deps/installs")" -eq 1 ] \
  && [ "$(wc -l < "$WS/.opencode/worktrees/s1/deps/installs")" -eq 1 ] \
  || fail "worktree-setup: заготовка не идемпотентна — ставит заново" ""
# Свой .env дерева не затирается.
printf 'MINE=1\n' > "$WS/.opencode/worktrees/s1/.env"; sgate s1
grep -q 'MINE=1' "$WS/.opencode/worktrees/s1/.env" \
  || fail "worktree-setup: свой .env дерева затёрт" ""
# Упал — проверка идёт, сбой подготовки рядом с красным.
sadd s3
printf '#!/usr/bin/env bash\necho boom-setup; exit 3\n' > "$WS/.opencode/worktrees/s3/.opencode/worktree-setup"
sgate s3; SCODE=$?
[ "$SCODE" -eq 2 ] && printf '%s' "$SGOUT" | grep -q 'worktree-setup упал (код 3)' \
  && printf '%s' "$SGOUT" | grep -q 'boom-setup' && printf '%s' "$SGOUT" | grep -q 'нет зависимостей' \
  || fail "worktree-setup: сбой подготовки не показан рядом с красным" "$SGOUT"
# Нет скрипта — no-op.
rm "$WS/.opencode/worktrees/old/.opencode/worktree-setup"
[ -z "$(python3 "$SCRIPTS/worktree_include.py" setup "$WS/.opencode/worktrees/old")" ] \
  || fail "worktree-setup: без скрипта не no-op" ""
python3 "$SCRIPTS/worktree_include.py" setup "$WS/.opencode/worktrees/old" \
  || fail "worktree-setup: без скрипта код не 0" ""
rm -rf "$WS"

# --- worktree_clean: слитые чистые деревья агентов убирает база ---------------
# Исполнитель коммитит всегда, и Claude Code его дерево не убирает: 02.12 у
# наставника 315 деревьев, 246 ГБ, забитый своп.
WC=$(mktemp -d)
git init -q --bare "$WC/origin.git"
git clone -q "$WC/origin.git" "$WC/m" 2>/dev/null
WM="$WC/m"; wg() { git -C "$WM" -c user.email=t@t -c user.name=t "$@"; }
wg commit -q --allow-empty -m init && wg branch -M main && wg push -q -u origin main 2>/dev/null
mkdir -p "$WM/.opencode/worktrees"
wtree() {  # <имя> → дерево agent-<имя> с веткой b-<имя> и коммитом
  wg worktree add -q -b "b-$1" "$WM/.opencode/worktrees/agent-$1" main 2>/dev/null
  echo "$1" > "$WM/.opencode/worktrees/agent-$1/$1.txt"
  git -C "$WM/.opencode/worktrees/agent-$1" add "$1.txt"
  git -C "$WM/.opencode/worktrees/agent-$1" -c user.email=t@t -c user.name=t commit -q -m "$1"
}
for n in merged squash feat open dirty locked fresh rebased ownenv; do wtree $n; done
wg merge -q --no-edit b-merged
wg cherry-pick b-rebased >/dev/null 2>&1   # вливание rebase'ом: тот же патч, другой коммит
wg merge -q --no-edit b-ownenv
echo "A=1" > "$WM/.env"; echo "SECRET=only-here" > "$WM/.opencode/worktrees/agent-ownenv/.env"
mkdir -p "$WM/.opencode/worktrees/agent-orphan/sub" "$WM/.opencode/worktrees/agent-orphanenv"
echo "A=1" > "$WM/.opencode/worktrees/agent-orphan/.env"; echo "B=2" > "$WM/.opencode/worktrees/agent-orphanenv/.env"
git -C "$WM" checkout -q b-squash -- squash.txt && wg commit -q -m "squash"   # склейка
git -C "$WM/.opencode/worktrees/agent-feat" push -q origin HEAD:refs/heads/feature/x 2>/dev/null
wg push -q origin main 2>/dev/null
echo x > "$WM/.opencode/worktrees/agent-dirty/new.txt"
wg worktree lock "$WM/.opencode/worktrees/agent-locked"
OLD=$(date -d '-5 hours' +%Y%m%d%H%M 2>/dev/null || date -v-5H +%Y%m%d%H%M)
for n in merged squash feat open dirty locked rebased ownenv; do
  touch -t "$OLD" "$WM/.opencode/worktrees/agent-$n" "$WM/.git/worktrees/agent-$n/index" "$WM/.git/worktrees/agent-$n/HEAD"
done
touch -t "$OLD" "$WM/.opencode/worktrees/agent-orphan" "$WM/.opencode/worktrees/agent-orphanenv"
WOUT=$(python3 "$SCRIPTS/worktree_clean.py" run "$WM")
for n in merged squash feat rebased orphan; do
  [ ! -d "$WM/.opencode/worktrees/agent-$n" ] || fail "worktree_clean: слитое ($n) не убрано" "$WOUT"
done
for n in open dirty locked fresh ownenv orphanenv; do
  [ -d "$WM/.opencode/worktrees/agent-$n" ] || fail "worktree_clean: убрано то, что убирать нельзя ($n)" "$WOUT"
done
git -C "$WM" rev-parse -q --verify b-merged >/dev/null && fail "worktree_clean: ветка слитого не снята" ""
git -C "$WM" rev-parse -q --verify b-squash >/dev/null || fail "worktree_clean: ветка склейки снята (-d её не снимает)" ""
grep -q 'убрано 5' "$WM/.opencode/logs/worktree-clean.log" || fail "worktree_clean: нет журнала" "$(cat "$WM/.opencode/logs/worktree-clean.log" 2>/dev/null)"
# hook: команда без слияния — ничего; без деревьев агентов — no-op.
printf '{"hook_event_name":"PostToolUse","cwd":"%s","tool_input":{"command":"ls"}}' "$WM" \
  | python3 "$SCRIPTS/worktree_clean.py" hook || fail "worktree_clean hook: код не 0" ""
[ ! -e "$WM/.git/muagba-worktree-clean" ] || fail "worktree_clean hook: сработал на ls" ""
printf '{"hook_event_name":"PostToolUse","cwd":"%s","tool_input":{"command":"git merge --ff-only x"}}' "$WM" \
  | python3 "$SCRIPTS/worktree_clean.py" hook
[ -e "$WM/.git/muagba-worktree-clean" ] || fail "worktree_clean hook: не сработал на git merge" ""
mkdir -p "$WC/bare" && git -C "$WC/bare" init -q
printf '{"hook_event_name":"SessionStart","cwd":"%s"}' "$WC/bare" | python3 "$SCRIPTS/worktree_clean.py" hook
[ ! -e "$WC/bare/.git/muagba-worktree-clean" ] || fail "worktree_clean hook: без деревьев агентов не no-op" ""
sleep 1; rm -rf "$WC"

# --- worktree_clean: деревья задач узнаются по branch-rules.json -------------
# До 0.3.0 уборщик знал только `agent-*`: слитые деревья `feature-*` копились
# рядом с брошенными, хотя правило проекта называет их так с самого начала.
WC2=$(mktemp -d)
git init -q --bare "$WC2/origin.git"
git clone -q "$WC2/origin.git" "$WC2/m" 2>/dev/null
WM2="$WC2/m"; w2() { git -C "$WM2" -c user.email=t@t -c user.name=t "$@"; }
w2 commit -q --allow-empty -m init && w2 branch -M main && w2 push -q -u origin main 2>/dev/null
mkdir -p "$WM2/.opencode/worktrees" "$WM2/.claude/worktrees"
cp "$SCRIPTS/../template/.opencode/branch-rules.json" "$WM2/.opencode/"
# Слитое дерево задачи и легаси-дерево уходят, неслитое остаётся.
w2 worktree add -q -b feature/001-x "$WM2/.opencode/worktrees/feature-001-x" main 2>/dev/null
printf 'x\n' > "$WM2/.opencode/worktrees/feature-001-x/x.txt"
git -C "$WM2/.opencode/worktrees/feature-001-x" add x.txt
git -C "$WM2/.opencode/worktrees/feature-001-x" -c user.email=t@t -c user.name=t commit -q -m x
w2 merge -q --ff-only feature/001-x
w2 worktree add -q -b fix/2 "$WM2/.opencode/worktrees/fix-2" main 2>/dev/null
printf 'y\n' > "$WM2/.opencode/worktrees/fix-2/y.txt"
git -C "$WM2/.opencode/worktrees/fix-2" add y.txt
git -C "$WM2/.opencode/worktrees/fix-2" -c user.email=t@t -c user.name=t commit -q -m y
w2 worktree add -q -b legacy/1 "$WM2/.claude/worktrees/legacy-1" main 2>/dev/null
printf 'z\n' > "$WM2/.claude/worktrees/legacy-1/z.txt"
git -C "$WM2/.claude/worktrees/legacy-1" add z.txt
git -C "$WM2/.claude/worktrees/legacy-1" -c user.email=t@t -c user.name=t commit -q -m z
w2 merge -q --ff-only legacy/1
w2 push -q origin main 2>/dev/null
OLD=$(date -d '-5 hours' +%Y%m%d%H%M 2>/dev/null || date -v-5H +%Y%m%d%H%M)
for n in feature-001-x fix-2; do
  touch -t "$OLD" "$WM2/.opencode/worktrees/$n" "$WM2/.git/worktrees/$n/index" "$WM2/.git/worktrees/$n/HEAD"
done
touch -t "$OLD" "$WM2/.claude/worktrees/legacy-1" "$WM2/.git/worktrees/legacy-1/index" "$WM2/.git/worktrees/legacy-1/HEAD"
WOUT=$(python3 "$SCRIPTS/worktree_clean.py" run "$WM2")
[ ! -d "$WM2/.opencode/worktrees/feature-001-x" ] \
  || fail "worktree_clean: слитое дерево задачи (feature-*) не убрано" "$WOUT"
[ ! -d "$WM2/.claude/worktrees/legacy-1" ] \
  || fail "worktree_clean: слитое легаси-дерево не убрано" "$WOUT"
[ -d "$WM2/.opencode/worktrees/fix-2" ] \
  || fail "worktree_clean: неслитое дерево задачи убрано" "$WOUT"
# Без проектного файла набор прежний: feature-* не трогаем.
w2 worktree add -q -b feature/003-y "$WM2/.opencode/worktrees/feature-003-y" main 2>/dev/null
printf 'q\n' > "$WM2/.opencode/worktrees/feature-003-y/q.txt"
git -C "$WM2/.opencode/worktrees/feature-003-y" add q.txt
git -C "$WM2/.opencode/worktrees/feature-003-y" -c user.email=t@t -c user.name=t commit -q -m q
w2 merge -q --ff-only feature/003-y && w2 push -q origin main 2>/dev/null
touch -t "$OLD" "$WM2/.opencode/worktrees/feature-003-y" \
  "$WM2/.git/worktrees/feature-003-y/index" "$WM2/.git/worktrees/feature-003-y/HEAD"
rm "$WM2/.opencode/branch-rules.json"
python3 "$SCRIPTS/worktree_clean.py" run "$WM2" >/dev/null
[ -d "$WM2/.opencode/worktrees/feature-003-y" ] \
  || fail "worktree_clean: без проектного файла набор шаблонов расширился" ""
rm -rf "$WC2"

# --- роли: тело и описание, модель и усилие задаёт проект -------------------
# В OpenCode модель выбирается проектом: agents.<роль>.model в opencode.jsonc.
# Роль не должна нести Claude-поля: они молча не работают.
python3 "$SCRIPTS/role_variants.py" --check >/dev/null 2>&1 \
  || fail "role_variants: вариант роли разошёлся с исходником" "$(python3 "$SCRIPTS/role_variants.py" --check)"
for R in "$SCRIPTS"/../agents/*.md; do
  FM=$(sed -n '2,/^---$/p' "$R")
  printf '%s\n' "$FM" | grep -q '^description: ' || fail "роль $(basename "$R") без description" ""
  if printf '%s\n' "$FM" | grep -qE '^(model|effort|autoCompactWindow|isolation|memory|tools|disallowedTools):'; then
    fail "роль $(basename "$R") несёт Claude-поле frontmatter" ""
  fi
done

# --- task_status: счётчик задач для строки состояния --------------------------
TS="$(mktemp -d)"
git -C "$TS" init -q -b 033-feature 2>/dev/null
mkdir -p "$TS/specs/032-old" "$TS/specs/033-feature" "$TS/.opencode/logs"
printf -- '- [ ] T1 a\n' > "$TS/specs/032-old/tasks.md"
printf -- '- [x] T1 a\n- [X] T2 b\n- [ ] T3 c\n- [ ] T4 d\n  - [ ] T5 e\n' > "$TS/specs/033-feature/tasks.md"
NOW=$(date +%FT%T)
{
  printf '{"ts":"%s","event":"SubagentStart","agent_id":"a1","agent_type":"muagba-base:implementer","session_id":"s1"}\n' "$NOW"
  printf '{"ts":"%s","event":"SubagentStart","agent_id":"a5","agent_type":"muagba-base:implementer","session_id":"s2"}\n' "$NOW"
  printf '{"ts":"%s","event":"SubagentStart","agent_id":"a2","agent_type":"muagba-base:implementer-deep"}\n' "$NOW"
  printf '{"ts":"%s","event":"SubagentStop","agent_id":"a2","agent_type":""}\n' "$NOW"
  printf '{"ts":"%s","event":"SubagentStart","agent_id":"a3","agent_type":"muagba-base:reviewer"}\n' "$NOW"
  printf '{"ts":"2020-01-01T00:00:00","event":"SubagentStart","agent_id":"a4","agent_type":"muagba-base:implementer"}\n'
} > "$TS/.opencode/logs/agents.jsonl"
OUT=$(printf '{"session_id":"s1","workspace":{"current_dir":"%s","project_dir":"%s"}}' "$TS" "$TS" | python3 "$SCRIPTS/task_status.py")
[ "$OUT" = "033 ✓2 ⏵1 ○2" ] || fail "task_status: спека по ветке, в работе — исполнители этой сессии; старый и остановленный не в счёт" "$OUT"
OUT=$(printf '{"session_id":"s3","cwd":"%s"}' "$TS" | python3 "$SCRIPTS/task_status.py")
[ "$OUT" = "033 ✓2 ⏵0 ○3" ] || fail "task_status: чужие исполнители не в работе у этой сессии" "$OUT"
git -C "$TS" checkout -q -b feature/no-number 2>/dev/null
OUT=$(printf '{"session_id":"s2","cwd":"%s"}' "$TS" | python3 "$SCRIPTS/task_status.py")
[ "$OUT" = "⏵1" ] || fail "task_status: без номера в ветке спека не угадывается — только в работе" "$OUT"
OUT=$(printf '{"session_id":"s3","cwd":"%s"}' "$TS" | python3 "$SCRIPTS/task_status.py")
[ -z "$OUT" ] || fail "task_status: без номера и без своих исполнителей — пусто" "$OUT"
rm -rf "$TS/specs"
OUT=$(printf '{"cwd":"%s"}' "$TS" | python3 "$SCRIPTS/task_status.py")
[ -z "$OUT" ] || fail "task_status: без specs/*/tasks.md — пустой вывод" "$OUT"
OUT=$(printf 'не json' | python3 "$SCRIPTS/task_status.py"; echo "rc=$?")
[ "$OUT" = "rc=0" ] || fail "task_status: битый вход — пусто и код 0" "$OUT"
rm -rf "$TS"

OUT=$(printf '{"cwd":"%s"}' "$(mktemp -d)" | python3 "$SCRIPTS/task_status.py" --json)
[ "$OUT" = "null" ] || fail "task_status --json: без specs/*/tasks.md — null для панели" "$OUT"

# --- task_status: задачи Narta сессии --------------------------------------------
TN="$(mktemp -d)"
git -C "$TN" init -q -b feature/no-number 2>/dev/null
mkdir -p "$TN/specs/001-x"; printf -- '- [ ] T1\n' > "$TN/specs/001-x/tasks.md"
cat > "$TN/t.jsonl" <<'JSONL'
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u1","name":"mcp__narta__take_task","input":{"task_id":"T-5"}}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u2","name":"mcp__narta__create_tasks","input":{"tasks":[{"title":"x"}]}}]}}
{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"u2","content":"{\"data\":{\"tasks\":[{\"id\":\"11111111-aaaa\",\"key\":\"T-6\"}]}}"}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u3","name":"mcp__narta__transition_task","input":{"task_id":"11111111-aaaa"}}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u4","name":"mcp__narta__get_task","input":{"task_id":"T-9"}}]}}
JSONL
IN=$(printf '{"session_id":"s9","transcript_path":"%s","workspace":{"current_dir":"%s","project_dir":"%s"}}' "$TN/t.jsonl" "$TN" "$TN")
OUT=$(printf '%s' "$IN" | python3 "$SCRIPTS/task_status.py" --narta-keys)
[ "$OUT" = '{"server": "narta", "keys": ["T-5", "T-6"]}' ] || fail "task_status --narta-keys: взятые и созданные, UUID через ответ create_tasks, чтение — не в счёт" "$OUT"
printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"u5","name":"mcp__narta-agent__take_task","input":{"task_id":"T-7"}}]}}' >> "$TN/t.jsonl"
OUT=$(printf '%s' "$IN" | python3 "$SCRIPTS/task_status.py" --narta-keys)
[ "$OUT" = '{"server": "narta-agent", "keys": ["T-5", "T-6", "T-7"]}' ] || fail "task_status --narta-keys: дочитывает с прошлого места" "$OUT"
mkdir -p "$TN/.opencode/logs/progress"
printf '{"done":3,"busy":1,"left":2,"tasks":[]}' > "$TN/.opencode/logs/progress/s9.json"
OUT=$(printf '%s' "$IN" | python3 "$SCRIPTS/task_status.py")
[ "$OUT" = "N ✓3 ⏵1 ○2" ] || fail "task_status: без спеки в ветке — итог Narta сессии" "$OUT"
printf '{"done":3,"busy":1,"review":4,"left":2,"tasks":[]}' > "$TN/.opencode/logs/progress/s9.json"
OUT=$(printf '%s' "$IN" | python3 "$SCRIPTS/task_status.py")
[ "$OUT" = "N ✓3 ⏵1 ◐4 ○2" ] || fail "task_status: на проверке — отдельно от «в работе»" "$OUT"
OUT=$(printf '{"session_id":"s8","cwd":"%s"}' "$TN" | python3 "$SCRIPTS/task_status.py")
[ -z "$OUT" ] || fail "task_status: итог Narta чужой сессии не показывается" "$OUT"
touch -d '1 hour ago' "$TN/.opencode/logs/progress/s9.json"
OUT=$(printf '%s' "$IN" | python3 "$SCRIPTS/task_status.py")
[ -z "$OUT" ] || fail "task_status: несвежий итог Narta не показывается" "$OUT"
OUT=$(printf '{"session_id":"s9","cwd":"%s"}' "$TN" | python3 "$SCRIPTS/task_status.py" --narta-keys)
[ "$OUT" = '{"server": "", "keys": []}' ] || fail "task_status --narta-keys: без стенограммы — пусто" "$OUT"
rm -rf "$TN"

# --- панель задач: TUI-часть OpenCode ---------------------------------------
# Runtime проверяется в интерактивном TUI; здесь — что файл и экспорт на месте.
[ -f "$SCRIPTS/../src/tui.tsx" ] || fail "панель задач: нет src/tui.tsx" ""
grep -q 'session.panel' "$SCRIPTS/../src/tui.tsx" \
  || fail "панель задач: нет слота session.panel" ""
grep -q '"./tui"' "$SCRIPTS/../package.json" \
  || fail "панель задач: package.json не экспортирует ./tui" ""

# --- entry.size: блоки базы не в счёт, свой текст — в счёт -------------------
ES=$(mktemp -d); git -C "$ES" init -q
{ seq 1 50 | sed 's/^/свой /'; echo '<!-- muagba:begin base-rules -->'; seq 1 250; echo '<!-- muagba:end base-rules -->'; } > "$ES/AGENTS.md"
[ "$(verdict "$ES" entry.size)" = ok ] \
  || fail "entry.size: блок base-rules не должен считаться" "$(detail "$ES" entry.size)"
seq 1 210 | sed 's/^/свой /' >> "$ES/AGENTS.md"
[ "$(verdict "$ES" entry.size)" != ok ] \
  || fail "entry.size: 260 строк своего текста должны краснеть" "$(detail "$ES" entry.size)"
rm -rf "$ES"
# Храповик: блок base-rules не растёт. Нужен больше — ужми и опусти порог.
BR=$(wc -l < "$(dirname "$SCRIPTS")/sync/blocks/base-rules.md")
[ "$BR" -le 230 ] || fail "base-rules.md вырос до $BR строк (порог 230)" "ужать блок, подробности — в документ базы"

# --- plugin_scope: в проекте только явно включённое --------------------------
PS=$(mktemp -d); mkdir -p "$PS/home/.opencode" "$PS/p/.opencode"
echo '{"enabledPlugins":{"muagba-base@muagba-pro":true,"docsys@docsys":true,"ui-ux@x":true,"fd@y":true,"off@z":false}}' > "$PS/home/.opencode/settings.json"
echo '{"enabledPlugins":{"fd@y":true}}' > "$PS/p/.opencode/settings.json"
echo '{"permissions":{"allow":["Bash(ls)"]},"disableClaudeAiConnectors":false}' > "$PS/p/.opencode/settings.local.json"
{ python3 "$SCRIPTS/plugin_scope.py" --root "$PS/p" --home "$PS/home" >/dev/null; [ $? -eq 1 ]; } \
  || fail "plugin_scope: без --apply при лишнем должен выходить с 1" ""
python3 "$SCRIPTS/plugin_scope.py" --root "$PS/p" --home "$PS/home" --apply >/dev/null
python3 - "$PS/p/.opencode/settings.local.json" <<'PY' || fail "plugin_scope: неверно записан settings.local.json" "$(cat "$PS/p/.opencode/settings.local.json")"
import json,sys
s=json.load(open(sys.argv[1]))
assert s["enabledPlugins"]=={"ui-ux@x":False}, s           # база, явно включённые проектом и выключенные не тронуты
assert s["syncClaudeAiPlugins"] is False
assert s["disableClaudeAiConnectors"] is False             # решение человека в личном файле не меняется
assert s["permissions"]["allow"]==["Bash(ls)"]             # прочее сохранено
assert "syncClaudeAiSkills" not in s
PY
python3 "$SCRIPTS/plugin_scope.py" --root "$PS/p" --home "$PS/home" >/dev/null \
  || fail "plugin_scope: после --apply должно быть чисто (выход 0)" ""
python3 "$SCRIPTS/plugin_scope.py" --root "$PS/none" --home "$PS/home" >/dev/null && [ ! -e "$PS/none" ] \
  || fail "plugin_scope: без .opencode/ — no-op" ""
rm -rf "$PS"

# --- cycle.delivery: конвейер поставки решён по каждой строке (ADR-0021) ------
# Заготовка «база: …» — не ответ: молча принятое по умолчанию никто не
# утверждал. У наставника тесты после слияния дали неделю красной develop.
CD=$(mktemp -d); mkdir -p "$CD/docs" "$CD/.opencode"
cp "$TEMPLATE/docs/workflow.md" "$CD/docs/workflow.md"
[ "$(verdict "$CD" cycle.delivery)" = "fail" ] || fail "cycle.delivery: заготовка каркаса принята за решение" ""
python3 - "$CD/docs/workflow.md" <<'PY'
import re,sys
p=sys.argv[1]; s=open(p).read()
s=re.sub(r"<база:[^|]*>", "как в базе", s)
open(p,"w").write(s)
PY
[ "$(verdict "$CD" cycle.delivery)" = "ok" ] || fail "cycle.delivery: все строки решены, а проба красная" "$(detail "$CD" cycle.delivery)"
python3 - "$CD/docs/workflow.md" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
s=s.replace("| Пропуск в прод | как в базе |","| Пропуск в прод | <база: решить> |")
open(p,"w").write(s)
PY
[ "$(verdict "$CD" cycle.delivery)" = "fail" ] && detail "$CD" cycle.delivery | grep -q 'Пропуск в прод' \
  || fail "cycle.delivery: нерешённая строка не названа" "$(detail "$CD" cycle.delivery)"
# Ось без одной ячейки — не описана: срочный маршрут без выкатки.
python3 - "$CD/docs/workflow.md" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
s=s.replace("| Пропуск в прод | <база: решить> |","| Пропуск в прод | как в базе |")
i=s.index("| Срочный |"); j=s.index("\n",i)
cells=s[i:j].split("|"); cells[-2]=" <база: решить> "; s=s[:i]+"|".join(cells)+s[j:]
s=s.replace("| Миграция данных | как в базе |","")
open(p,"w").write(s)
PY
D=$(detail "$CD" cycle.delivery)
[ "$(verdict "$CD" cycle.delivery)" = "fail" ] && printf '%s' "$D" | grep -q 'Маршрут — Срочный' && printf '%s' "$D" | grep -q 'миграция данных' \
  || fail "cycle.delivery: ось без ячейки или строки не названа" "$D"
rm -rf "$CD"

# --- heavy-slot: не больше N тяжёлых прогонов на машину (ADR-0021) ----------
# 02–03.12 пять сессий разом гоняли jest — 1367 процессов node, машина упала.
HS=$(mktemp -d); HSB="$TEMPLATE/.opencode/heavy-slot"
hs() { MUAGBA_HEAVY_DIR="$HS" MUAGBA_HEAVY_POLL=0.1 "$HSB" "$@"; }
MUAGBA_HEAVY_SLOTS=1 hs -- sleep 1.5 & HSP=$!
sleep 0.3
T0=$(date +%s%N); MUAGBA_HEAVY_SLOTS=1 hs -- true 2>/dev/null; T1=$(date +%s%N)
wait $HSP
[ $(( (T1 - T0) / 1000000 )) -ge 900 ] || fail "heavy-slot: второй прогон не ждал занятый слот" "$(( (T1 - T0) / 1000000 )) мс"
MUAGBA_HEAVY_SLOTS=2 hs -- sh -c 'exit 7'; [ $? = 7 ] || fail "heavy-slot: код команды потерян" ""
MUAGBA_HEAVY_SLOTS=0 hs -- sh -c 'exit 3'; [ $? = 3 ] || fail "heavy-slot: без предела команда не идёт напрямую" ""
# check.sh --ready: цель check-ready через слот, полная не идёт.
CR=$(mktemp -d); mkdir -p "$CR/.opencode"
cp "$SCRIPTS/../tests/fixtures/checks/legacy-check.sh" "$CR/.opencode/check.sh"
cp "$TEMPLATE/.opencode/check-frames.py" "$HSB" "$CR/.opencode/"
printf 'check-ready:\n\ttouch ready.ran\ncheck:\n\ttouch full.ran\n' > "$CR/Makefile"
MUAGBA_HEAVY_DIR="$HS" bash "$CR/.opencode/check.sh" --ready >/dev/null 2>&1
[ -f "$CR/ready.ran" ] && [ ! -f "$CR/full.ran" ] || fail "check.sh --ready: шла не цель check-ready" "$(ls "$CR")"
MUAGBA_HEAVY_DIR="$HS" bash "$CR/.opencode/check.sh" >/dev/null 2>&1
[ -f "$CR/full.ran" ] || fail "check.sh: полная проверка не пошла" "$(ls "$CR")"
rm -rf "$HS" "$CR"
# Вложенный вызов идёт сразу: слот уже держит родитель (иначе check.sh,
# державший слот, ждал бы сам себя при одном свободном).
HS=$(mktemp -d)
MUAGBA_HEAVY_SLOTS=1 MUAGBA_HEAVY_HELD=1 MUAGBA_HEAVY_DIR="$HS" timeout 5 "$HSB" -- true \
  || fail "heavy-slot: вложенный вызов ждал слот" ""
# Предел памяти: перерасход убивает прогон, а не сессию. Только где есть
# systemd --user — на CI его может не быть, там heavy-slot идёт без предела.
if systemd-run --user --scope --quiet -p MemoryMax=1G -- true >/dev/null 2>&1; then
  # Предел читаем из группы прогона, а не проверяем убийством: настоящий
  # OOM в тесте пишет в журнал ядра и пугает человека уведомлением.
  MAX=$(MUAGBA_HEAVY_DIR="$HS" MUAGBA_HEAVY_MEM=40M "$HSB" -- sh -c 'cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max"' 2>/dev/null)
  [ "$MAX" = $((40*1024*1024)) ] || fail "heavy-slot: прогон не получил предел MUAGBA_HEAVY_MEM" "memory.max=$MAX"
fi
rm -rf "$HS"

# --- heavy_guard: тяжёлое без слота не проходит (.opencode/heavy-commands) -----
# 03.12 14:37 исполнитель narta запустил pytest -n 6 мимо слота.
HG=$(mktemp -d); git -C "$HG" init -q; mkdir -p "$HG/.opencode"
hg() { printf '{"tool_input":{"command":%s},"cwd":"%s"}' \
  "$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$1")" "$HG" \
  | bash "$SCRIPTS/guard-bash.sh" >/dev/null 2>&1; echo $?; }
[ "$(hg 'npx jest a')" = 0 ] || fail "heavy_guard: без файла списка не no-op" ""
cp "$TEMPLATE/.opencode/heavy-commands" "$HG/.opencode/"
while IFS=$'\t' read -r want c; do
  got=$(hg "$c"); [ "$got" = 2 ] && got=BLOCK || got=OK
  [ "$got" = "$want" ] || fail "heavy_guard: ждали $want, вышло $got" "$c"
done <<'CASES'
BLOCK	cd services/frontend && npx jest __tests__/x
BLOCK	CI=1 uv run pytest -q -n 6
BLOCK	python manage.py test courses
BLOCK	docker run --rm img npx jest a
BLOCK	npx tsc --noEmit -p tsconfig.json
OK	./.opencode/heavy-slot -- npx jest x
OK	grep -rn jest src
OK	cat jest.config.js
OK	npm run lint
OK	uv run pytest -q tests/test_one.py
OK	gh pr create --title t --body "прогнал jest --maxWorkers=2, pytest -n 4"
OK	python3 -c "print('npx jest')"
OK	git commit -m "jest: предел воркеров"
BLOCK	docker run --rm img sh -c "cd /app && npx jest a"
BLOCK	bash -c "uv run pytest -n 6"
CASES
rm -rf "$HG"

# --- ночные запреты: матчер правил (src/night.ts) ---------------------------
# nightDenied меняет эффект permission.evaluate, поэтому проверяется отдельно
# от switch/launcher: правило base.json и проекта должно срабатывать на
# shell-команду, а read — не трогать.
if [ "${1:-}" != --hooks-only ]; then
  OUT=$(node "$HERE/night.test.mjs" 2>&1) || fail "night: ночные запреты" "$OUT"
  OUT=$(node "$HERE/location-policy.test.mjs" 2>&1) || fail "location: роли и права" "$OUT"
  OUT=$(node "$HERE/permissions.test.mjs" 2>&1) || fail "permissions: профили ролей" "$OUT"
  OUT=$(node --test "$HERE/project-permissions.test.mjs" 2>&1) || fail "permissions: шаблоны и границы рабочего каталога" "$OUT"
  OUT=$(node --test "$HERE/permissions-config.test.mjs" 2>&1) || fail "permissions: сборка проектного JSONC" "$OUT"
  OUT=$(node "$HERE/policy.test.mjs" 2>&1) || fail "policy: проектная политика веток" "$OUT"
  OUT=$(node "$HERE/worktree.test.mjs" 2>&1) || fail "worktree: имена веток и деревьев" "$OUT"
  OUT=$(node "$HERE/branch.test.mjs" 2>&1) || fail "branch: единый источник правил веток и деревьев" "$OUT"
  OUT=$(node "$HERE/orchestrator.test.mjs" 2>&1) || fail "orchestrator: маршруты, шаги и расходы" "$OUT"
  OUT=$(node --test "$HERE/narta_handoff.test.mjs" 2>&1) || fail "orchestrator: сдача карточек Narta" "$OUT"
  OUT=$(node "$HERE/task-progress.test.mjs" 2>&1) || fail "панель задач: фичи, статусы и токены" "$OUT"
fi

# --- shell_split: класс команды без текста (журнал ожиданий) ----------------
# Плагин зовёт этот CLI на permission.asked, чтобы preflight считал простой
# по классу, а не по тексту команды.
OUT=$(printf 'git push origin main && gh pr create --title x' | python3 "$SCRIPTS/shell_split.py")
[ "$OUT" = "git push+gh pr" ] || fail "shell_split: класс команды" "$OUT"
OUT=$(printf 'rm SECRETTEXT' | python3 "$SCRIPTS/shell_split.py")
[ "$OUT" = "rm" ] || fail "shell_split: аргумент попал в класс" "$OUT"

# --- release_check: main — выпущенное состояние ------------------------------
# Плагин ставят по `#main`, поэтому main обязан стоять ровно на теге версии:
# иначе проект получает невыпущенный код. Проверяем и зелёный случай, и
# каждую причину отказа текстом — код 1 без причины сторожем не считается.
RC=$(mktemp -d)
git -C "$RC" init -q
git -C "$RC" config user.email t@t
git -C "$RC" config user.name t
printf '{"name":"x","version":"0.1.0"}\n' > "$RC/package.json"
git -C "$RC" add package.json
git -C "$RC" commit -qm init
git -C "$RC" tag v0.1.0
rel() { OUT=$(python3 "$SCRIPTS/release_check.py" --root "$RC" 2>&1); CODE=$?; }

rel
[ "$CODE" -eq 0 ] || fail "release_check: HEAD на теге должен быть зелёным" "$OUT"

# Аннотированный тег — объект тега, а не коммит: снимается через ^{commit}.
git -C "$RC" tag -d v0.1.0 >/dev/null
git -C "$RC" tag -a v0.1.0 -m 0.1.0
rel
[ "$CODE" -eq 0 ] || fail "release_check: аннотированный тег не признан тегом" "$OUT"

# Коммит после тега — ровно тот случай, ради которого сторож и заведён.
printf 'x\n' > "$RC/later.txt"
git -C "$RC" add later.txt
git -C "$RC" commit -qm later
rel
[ "$CODE" -eq 1 ] && printf '%s' "$OUT" | grep -q 'не на теге v0.1.0' \
  || fail "release_check: коммит после тега не назван" "$OUT"

# Версия без тега: выпуск не закончен.
printf '{"name":"x","version":"0.2.0"}\n' > "$RC/package.json"
git -C "$RC" commit -qam bump
rel
[ "$CODE" -eq 1 ] && printf '%s' "$OUT" | grep -q 'тега v0.2.0 нет' \
  || fail "release_check: версия без тега не названа" "$OUT"

# Тег другой версии — не тот выпуск.
git -C "$RC" tag v9.9.9
rel
[ "$CODE" -eq 1 ] && printf '%s' "$OUT" | grep -q 'тега v0.2.0 нет' \
  || fail "release_check: тег чужой версии принят за выпуск" "$OUT"

# package.json без version — красный с причиной, а не с трассировкой.
printf '{"name":"x"}\n' > "$RC/package.json"
rel
[ "$CODE" -eq 1 ] && printf '%s' "$OUT" | grep -q 'нет строки version' \
  || fail "release_check: package.json без version не назван" "$OUT"
rm -rf "$RC"

# --- setup_state: согласованность базы с самой собой ------------------------
if [ "${1:-}" != --hooks-only ]; then
  python3 "$SCRIPTS/setup_state.py" --check-spec >/dev/null 2>&1 \
    || fail "setup_state --check-spec" "реестр проб разошёлся с docs/gates.md"
  python3 "$SCRIPTS/setup_state.py" --check-questions >/dev/null 2>&1 \
    || fail "setup_state --check-questions" "есть машинная проба без вопроса в банке"
fi

[ -z "$(ls -A "$SANDBOX")" ] || fail "прогон насорил в песочницу проекта сессии" "$(ls -A "$SANDBOX")"
# --- check-run: продолжение проверки с упавшего шага ------------------------
CR=$(mktemp -d)
cp "$(dirname "$SCRIPTS")/template/.opencode/check-run.sh" "$CR/check-run.sh"
msg=$(
  cd "$CR" || exit 1
  git init -q .
  git config user.email t@t
  git config user.name t
  cat > check.sh <<'SH'
#!/usr/bin/env bash
set -uo pipefail
. ./check-run.sh
run true
run sh -c 'if [ -f once ]; then rm once; exit 1; fi'
run true
SH
  chmod +x check.sh
  git add -A && git commit -qm init

  touch once
  ./check.sh >/dev/null 2>&1
  [ $? -eq 1 ] || { echo "падение шага не вернуло 1"; exit 1; }
  [ "$(sed -n 's/^status=//p' "$(git rev-parse --absolute-git-dir)/muagba-check-state")" = failed ] \
    || { echo "состояние не failed"; exit 1; }

  out=$(MUAGBA_CHECK_RESUME=1 ./check.sh 2>&1)
  [ $? -eq 0 ] || { echo "продолжение не позеленело: $out"; exit 1; }
  printf '%s' "$out" | grep -q 'пропущено' || { echo "зелёный шаг не пропущен"; exit 1; }

  out=$(MUAGBA_CHECK_RESUME=1 ./check.sh 2>&1)
  printf '%s' "$out" | grep -q 'пропущено' && { echo "пропуск после зелёного прогона"; exit 1; }

  touch once
  ./check.sh >/dev/null 2>&1
  echo '# меняет дерево' >> check.sh
  out=$(MUAGBA_CHECK_RESUME=1 ./check.sh 2>&1)
  printf '%s' "$out" | grep -q 'пропущено' && { echo "пропуск при изменённом дереве"; exit 1; }

  # run_label: своя подпись в состоянии — для шагов через run_in
  cat > label.sh <<'SH'
#!/usr/bin/env bash
. ./check-run.sh
run_label "(frontend) tsc" sh -c 'exit 3'
SH
  chmod +x label.sh
  ./label.sh >/dev/null 2>&1
  [ "$(sed -n 's/^label=//p' "$(git rev-parse --absolute-git-dir)/muagba-check-state")" = "(frontend) tsc" ] \
    || { echo "run_label: подпись не записана"; exit 1; }
  exit 0
) || fail "check-run: продолжение с упавшего шага" "$msg"
rm -rf "$CR"

rm -rf "$SANDBOX"
[ "$FAILED" -eq 0 ] && echo "хуки и пробы: ок"
exit "$FAILED"
