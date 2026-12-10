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
при необходимости — отдельный git worktree, и возвращает отчёт.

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

- `docsys` — отдельный плагин, переносится своим репозиторием;
- `night-switch off` и `night_report` — в работе;
- TUI-панель проверена статически, не в интерактивном TUI;
- часть аналитики (`preflight`, `bottlenecks`) ещё читает клодовские
  стенограммы.

Ход работ — `docs/opencode-migration/TASKS.md`, результаты spike —
`docs/opencode-migration/spike-results.md`.
