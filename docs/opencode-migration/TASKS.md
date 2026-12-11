# Задачи переноса muagba-base на OpenCode

Отметки: `[x]` сделано, `[~]` частично, `[ ]` не начато.

## Сводка

| Этап | Сделано | Осталось |
|---|---|---|
| Spike | 8 | 1 частично (TUI) |
| Основной порт | 53 пункта | 9 частично, 1 не начато |

**Закрыты:** WP2 (`.claude/` → `.opencode/`), WP3 (защита и `guards`) — кроме проектной карты прав.

## Этап 0. Spike

- [x] S1. Отдельный репозиторий из истории muagba-pro + ветка `spike`
- [x] S2. Минимальный плагин и тестовый проект
- [x] S3. `execute.before`/`execute.after`: блокировка и наблюдение
- [x] S4. `permission.evaluate`: динамический `deny`
- [x] S5. Гейт на `session.execution.succeeded` + `session.prompt`
- [x] S6. Сабагенты, `parentID`, глубина 2
- [x] S7. Worktree через `worktree.create` + `session.move`
- [~] S8. Трансформации агентов/скилов/команд; TUI не проверен в CLI
- [x] S9. ADR с результатами (`docs/opencode-migration/spike-results.md`)

## Основной порт

### WP1. Каркас репозитория — частично

- [x] Убраны `marketplace.json`, `plugin.json`, `hooks/hooks.json`, `tasks.tsx`, клодовские tests/types
- [x] `package.json` с `exports` `./server` и `./tui`
- [x] `src/server.ts`, `src/adapter.ts`, `src/gate.ts`, `src/config.ts`
- [x] `src/tui.tsx` — панель и `/progress`
- [x] CI и `run.sh`: все проверки OpenCode зелёные
- [x] `README`/`AGENTS.md` переписаны под OpenCode

### WP2. `.claude/` → `.opencode/` — частично

- [x] Скрипты, скилы, роли, вопросы, sync и night переехали в корень
- [x] `CLAUDE.md` репозитория стал `AGENTS.md`
- [x] `agentDir()` умеет `.opencode` с откатом на `.claude`
- [x] Заменить литералы `.claude/` в скриптах, шаблоне и sync
- [x] Перенести шаблон и `sync/manifest.json` на `.opencode`
- [x] Убрать `template/.opencode/settings.json`, добавить `template/opencode.jsonc`
- [x] Тест `scripts/tests/paths.sh`: проектные пути только в `.opencode`

### WP3. Защита и права — частично

- [x] `protect-paths.sh` вызывается из `execute.before`
- [x] `guard-bash.sh` вызывается из `execute.before`
- [x] `frame_lock.py guard` вызывается из `execute.after`
- [x] `permission.evaluate`: базовый `deny` для `.env`, кроме `.env.example`
- [x] `guards off/on/status`: пометка в git common dir, уведомление через instructions
- [~] Права проекта в `opencode.jsonc`: базовые есть в шаблоне, setup ещё не пишет

### WP4. Роли и модели — частично

- [x] Роли регистрируются из `agents/*.md` без захардкоженной модели
- [x] `muagba_dispatch` с worktree
- [x] Проектная модель может наследоваться от сессии
- [x] Карта `agents.<роль>.model` в `opencode.jsonc` (нативно) + `muagba_check_role`
- [x] Варианты/усилие/бюджет: `muagba_models` отдаёт variants и reasoning
- [x] `muagba_roles`: какие роли и какая модель у каждой
- [x] Удалить `role_model.py`; роли больше не несут Claude-поля
- [~] Тесты на разных провайдерах: проверен `ds-opencode` с variants; нужны ещё провайдеры

### WP5. Скилы и команды — частично

- [x] Скилы из пакета регистрируются через `skill.transform`
- [x] Команды `muagba-base/<скил>` регистрируются через `command.transform`
- [x] `MUAGBA_PLUGIN_ROOT` и `MUAGBA_PROJECT_DIR` прокидываются в shell
- [x] Заменить `${CLAUDE_PLUGIN_ROOT}` на `${MUAGBA_PLUGIN_ROOT}` в текстах скилов
- [~] Команда `/muagba-base/setup-project` отработала через `opencode run`; TUI-палитру вручную не открывали

### WP6. Каркас и setup

- [x] `opencode.jsonc`-шаблон: базовые права, compaction, worktree
- [x] `AGENTS.md` + вложенные `AGENTS.md` вместо `paths:`
- [x] `setup_state.py`, `copy_template.py`, вопросы банка: OpenCode-конфиг, compaction, роли, вложенные `AGENTS.md`
- [x] Проверка docsys как внешней зависимости: `.opencode/doc-config.json`, `DOCSYS_HOME`/`DOCSYS_SCRIPTS`
- [x] Э0–Э11: пройдены все 12 этапов на `muagba-e2e` (docsys — скриптами через временный мост)

### WP7. Гейт

- [x] Гейт на `session.execution.succeeded` и `session.prompt`
- [x] `SubagentStop` по `parentID`/`agent`
- [x] Бюджет 8 блокировок
- [x] Отпечаток дерева и кеш зелёных — в `gate.ts`, без стенограмм
- [x] Фоновые shell (`defer`), таймаут и «остановка ради вопроса»
- [x] `MUAGBA_GATE_EVENT`, `MUAGBA_GATE_ALWAYS`, `MUAGBA_GATE_STOP`

### WP8. Наблюдаемость

- [x] `agents.jsonl`: setup, agent_start, SubagentStart/Stop, turn, gate, permission
- [x] Напоминание журнала по `session.usage.updated`
- [x] Компакция: сохранение выжимки и возврат инвариантов
- [~] `task_status`: совместимые события есть, Narta ещё читает транскрипты
- [x] `preflight`: правила shell из `opencode.jsonc` и `guard-bash`
- [x] `bottlenecks`: журнал агентов, роли, гейт, ожидания

### WP9. Ночной режим

- [x] `opencode-night` на `--standalone`
- [x] Правила ночи: env `MUAGBA_MODE`, `approved.json`, отказ вместо вопроса
- [x] `morning.md`: отложенные действия
- [x] `night_switch off` и session-маркер `closed/<session>.json`
- [x] `night_report`: `morning.md` + `night_deferred`

### WP10. TUI

- [x] `/progress` и `src/tui.tsx`
- [~] Панель `session.panel`: счёт, исполнители, «свернуть»
- [~] Строка состояния `prompt.footer.status`
- [~] Проверка в TUI: TUI загружается без ошибок плагина; панель вручную не открывали

### WP11. Релиз

- [x] README и CHANGELOG
- [x] `version_check` встроен в старт: предупреждение приходит в сессию
- [~] CI обновлён; e2e T001 на readstat прошёл, полный прогон CI — на выпуске
- [x] Тег `v0.1.0` и GitHub Release

## Вне этого репозитория

- [x] `docsys-opencode`: команды, скил, `execute.after`, `.opencode/doc-config.json` — выпущен 0.4.2
