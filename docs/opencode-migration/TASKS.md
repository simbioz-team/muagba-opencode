# Задачи переноса muagba-base на OpenCode

Отметки: `[x]` сделано, `[~]` частично, `[ ]` не начато.

## Этап 0. Spike

- [x] S1. Отдельный репозиторий из истории muagba-pro + ветка `spike`
- [x] S2. Минимальный плагин и тестовый проект
- [x] S3. `execute.before`/`execute.after`: блокировка и наблюдение
- [x] S4. `permission.evaluate`: динамический `deny`
- [x] S5. Гейт на `execution.succeeded` + `session.prompt`
- [x] S6. Сабагенты, `parentID`, глубина 2
- [x] S7. Worktree через `worktree.create` + `session.move`
- [~] S8. Трансформации агентов/скилов/команд; TUI не проверен в CLI
- [x] S9. ADR с результатами (`docs/opencode-migration/spike-results.md`)

**Итог: 8 из 9 сделано, 1 частично (TUI).**

## Основной порт

### WP1. Каркас репозитория

- [ ] Убрать клодовские `.claude-plugin/`, `marketplace.json`, `hooks/hooks.json`, `tasks.tsx`
- [ ] `package.json` с `exports` для `./server` и `./tui`
- [ ] `src/server.ts`, `src/adapter.ts`, `src/gate.ts`, `src/roles.ts`
- [ ] CI и `run.sh`

### WP2. `.claude/` → `.opencode/`

- [ ] Единый `MUAGBA_DIR`/`agent_path()` в bash и python
- [ ] Заменить литералы `.claude/` в скриптах, questions, skills
- [ ] Перенести шаблон, sync manifest, setup state
- [ ] Тест: в коде не осталось `.claude`

### WP3. Защита и права

- [ ] `protect-paths`, `guard-bash`, `heavy_guard`, `rm`, `branch_policy`
- [ ] `permission.evaluate` для базовых запретов
- [ ] `guards off/on/status`
- [ ] Права проекта в `opencode.jsonc`

### WP4. Роли и модели

- [ ] Регистрация ролей без захардкоженных моделей
- [ ] Карта `agents.<роль>.model` в `opencode.jsonc`
- [ ] Варианты/усилие/бюджет через `#variant` и `capabilities.reasoning`
- [ ] `muagba_models` для setup
- [ ] `muagba_dispatch` с worktree
- [ ] Удалить `role_model.py`
- [ ] Тесты на разных провайдерах

### WP5. Скилы и команды

- [ ] Портировать `SKILL.md`
- [ ] `$MUAGBA_PLUGIN_ROOT` через `ctx.shell.hook("create.before")`
- [ ] Команды `/muagba-base/*`

### WP6. Каркас и setup

- [ ] `opencode.jsonc`-шаблон
- [ ] `AGENTS.md` + вложенные `AGENTS.md` вместо `paths:`
- [ ] `setup_state.py`, `copy_template.py`, вопросы банка
- [ ] Проверка docsys как внешней зависимости
- [ ] Э0–Э11 на тестовом проекте

### WP7. Гейт

- [ ] `gate_key`/`gate_scope` без стенограмм
- [ ] Фоновые shell, вопрос, таймаут, бюджет блокировок
- [ ] `MUAGBA_GATE_EVENT`
- [ ] `SubagentStop` по `session.created`/`execution.succeeded`

### WP8. Наблюдаемость

- [ ] `agents.jsonl` из событий
- [ ] `task_status`, `preflight`, `bottlenecks`
- [ ] `night_report`
- [ ] Компакция и инварианты

### WP9. Ночной режим

- [ ] `opencode-night` на `--standalone`
- [ ] Маркер сессии и `night_rules`
- [ ] `morning.md`
- [ ] `night_switch off`

### WP10. TUI

- [ ] Панель `session.panel`
- [ ] `/progress`
- [ ] Строка состояния `prompt.footer.status`
- [ ] Проверка в интерактивном TUI

### WP11. Релиз

- [ ] README и миграционные заметки
- [ ] `version_check`
- [ ] CI/e2e
- [ ] Тег и GitHub Release

**Основной порт: 0 из 11 пакетов начато.**

## Вне этого репозитория

- [ ] `docsys-opencode`: команды, скил, `execute.after`, `.opencode/doc-config.json`
