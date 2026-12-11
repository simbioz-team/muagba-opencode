# muagba-opencode

База окружения для мультиагентной разработки на **OpenCode**. Отдельный
репозиторий-форк: клодовская версия остаётся в
[`simbioz-team/muagba-pro`](https://github.com/simbioz-team/muagba-pro).

Что даёт:

- защиту путей и опасных команд;
- гейт проверки в конце хода;
- роли `architect` / `researcher` / `implementer` / `reviewer` / `acceptance`
  и их варианты `-deep` / `-light`;
- модель, variant и усилие — **на каждую роль отдельно**, у любого провайдера;
- worktree-изоляцию исполнителя;
- ночной режим и журнал агентов;
- setup-скил, который проводит проект по этапам Э0–Э11.

## Установка

Плагин ставится как пакет OpenCode:

```jsonc
// opencode.jsonc
{
  "plugins": ["github:simbioz-team/muagba-opencode"]
}
```

Локально:

```jsonc
{
  "plugins": ["/path/to/muagba-opencode"]
}
```

Зависимости базы: `bash`, `git`, `python3`. Node/Bun даёт сам OpenCode.

## Настройка проекта

Открой OpenCode в каталоге проекта и запусти:

```text
/muagba-base/setup-project
```

Скил проведёт по этапам Э0–Э11, проверит каждый пробами и остановится там,
где нужен ответ человека. Состояние выводится заново, поэтому настройку можно
прервать и продолжить.

## Роли и модели

Роли приходят с плагином. Модель и рассуждение проект задаёт сам:

```jsonc
{
  "agents": {
    "architect":         { "model": "openai/gpt-6.1-sol#high" },
    "implementer":       { "model": "anthropic/claude-sonnet-5-5#medium" },
    "implementer-light": { "model": "anthropic/claude-haiku-5-5" },
    "reviewer-deep":     { "model": "google/gemini-3-pro#high" }
  }
}
```

- модель — `provider/model`, variant — `#high` / `#medium` / `#none` и другие,
  которые предлагает модель;
- нет `model` — роль наследует модель сессии;
- для setup есть инструменты `muagba_models`, `muagba_roles`,
  `muagba_check_role`.

Никаких захардкоженных моделей в базе нет: работает любой провайдер OpenCode.

## Защита

- `protect-paths.sh` — правка путей из `.opencode/protected-paths.txt`;
- `guard-bash.sh` — опасные команды, force-push, `reset --hard`, `clean -fd`,
  тяжёлые прогоны без слота;
- `branch_guard.sh` — создание ветки не по шаблону
  `.opencode/branch-rules.json`: `git switch -c`, `git checkout -b/-B`,
  `git branch <имя>`, `git worktree add -b`; файла нет — хук молчит;
- `frame_lock.py` — сторож файлов базы;
- `permission.evaluate` — динамические запреты, `.env`, ночной режим;
- гейт на `session.execution.succeeded` возвращает ход, если
  `.opencode/check.sh` красный.

Снять ограничения на время — человек, командой:

```bash
! ./.opencode/guards off
! ./.opencode/guards on
! ./.opencode/guards status
```

Пометка живёт в общем каталоге git и действует во всех рабочих деревьях.
Статические правила `opencode.jsonc` она не переписывает — это названный
предел.

## Роли HQ и фичи

- **HQ** — главный координатор продукта: портфель, запуск координаторов фич,
  вливание в основную ветку.
- **Координатор фичи** — главная сессия одной фичи: план, задачи, роли,
  сведение.
- **Специалист** — субагент: `architect`, `implementer`, `reviewer` и т.д.

Исполнитель запускается через `muagba_dispatch`: он создаёт дочернюю сессию,
при необходимости — отдельный git worktree, и возвращает отчёт. С `feature:
<ключ>` дерево называется `feature-<ключ>`, а ветка — `feature/<ключ>`; без
него имя прежнее, `muagba-<роль>-<время>`, и ветка не создаётся.

## Имена веток и деревьев

Один машинный источник — `.opencode/branch-rules.json` проекта (заготовка в
`template/.opencode/`). По нему:

- `branch_guard.sh` не даёт создать ветку вне шаблонов (`feature/<key>`,
  `fix/<key>`, `release-<version>`);
- `muagba_dispatch` проверяет `feature`/`branch` до создания дерева и зовёт
  ветку `feature/<key>`, а дерево — `feature-<key>`;
- `worktree_clean.py` узнаёт деревья задач (`feature-*`, `fix-*`), агентов и
  старый каталог `.claude/worktrees/*`;
- проба `git.branch-rules` проверяет схему и согласованность шаблонов.

Проект переопределяет файл под свою схему. Нет проектного файла — guard
молчит, уборщик работает по прежнему `agent-*`, setup предупреждает.

## Ночь

```bash
./.opencode/opencode-night --approved .opencode/night/approved.json
```

Лаунчер поднимает отдельный сервер (`--standalone`), поэтому `MUAGBA_MODE=night`
принадлежит только этому процессу. Вопросы и действия вне утверждённого
получают отказ и попадают в `.opencode/logs/morning.md`.

## Наблюдаемость

Журнал — `.opencode/logs/agents.jsonl`: запуск и завершение ролей, ходы,
решения гейта, отложенное ночью. Выжимки сжатия — `.opencode/logs/compact/`.

TUI-панель: `/progress`. Строка состояния — слот
`prompt.footer.status`.

## Что ещё не перенесено

- TUI-панель и строка состояния проверены статически, не в интерактивном TUI;
- проверены модели одного провайдера (`ds-opencode`), другие — нет;
- setup не пишет проектные права в `opencode.jsonc` — только базовые в каркасе;
- `task_status` совместим с журналом, но Narta ещё читает клодовские
  стенограммы;
- `docsys` — отдельный плагин (`docsys-opencode`), ставится рядом.

Честная таблица «что перенесено, где замена и чего нет» —
`docs/opencode-migration/parity.md`.

Ход работ — `docs/opencode-migration/TASKS.md`, результаты spike —
`docs/opencode-migration/spike-results.md`.
