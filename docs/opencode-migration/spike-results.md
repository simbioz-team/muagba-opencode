# Spike: результаты

Окружение: OpenCode `2.5.1`, Bun `1.24`, модель `ds-opencode/deepseek-flash`.
Тестовый проект — `spike/fixture/` (копируется в отдельный git-репозиторий, чтобы
worktree не оказался вложенным в этот репозиторий).

## Что подтвердилось

| # | Проверка | Результат |
|---|---|---|
| S3 | `tool.hook("execute.before")` | `throw` блокирует `write`, `edit`, `patch`, `shell`; причина видна модели |
| S3 | `tool.hook("execute.after")` | есть `tool`, `input`, `status`, `result`/`error`; вызывается и для успеха, и для ошибки |
| S4 | `permission.hook("evaluate")` | `effect` меняется с `allow` на `deny`, причина доходит до модели как `permission.rejected` |
| S5 | `session.execution.succeeded` + `session.prompt` | ход переоткрывается, второй ответ получен, счётчик сработал один раз |
| S6 | сабагент | `session.get` даёт `parentID` и `agent` для ребёнка; главная сессия их не имеет |
| S6 | глубина 2 | `build → spike-lead → spike-child` работает при `experimental.subagent_depth: 2` |
| S7 | worktree | `worktree.create` → `session.create({parentID})` → `session.move` → `session.prompt`; ребёнок реально работает в worktree и отвечает `pwd` из него |
| S8 | агенты | `ctx.agent.transform` регистрирует роль; вызов по имени работает |
| S8 | скилы | `ctx.skill.transform` регистрирует скил; `skill` tool загружает его |
| S8 | команды | `ctx.command.transform` регистрирует команду; она видна в списке команд |

## Что важно знать

1. **Поток событий общий на сервер.** Плагин, загруженный в проекте A, получает
   события сессий проекта B. Фильтровать нужно по `data.location.directory` /
   `projectID`; `ctx.location` — это место плагина, а не место события.
2. **Имена полей другие.** У инструментов путь — `path`, а не `file_path`.
   `shell` — `input.command`. `patch` — `input.patchText`/секции. У `execute.before`
   для Code Mode видны и `execute`, и вложенный инструмент.
3. **`session.get` для главной сессии не содержит `parentID`/`agent`.** Для
   ребёнка содержит. Надёжнее вести карту из `session.created`, где есть
   `parentID`, `agent`, `model`, `location`.
4. **`session.get` даёт фактическую модель, `variant`, токены, стоимость и
   `outcome`.** Это готовый источник для журнала вместо стенограмм.
5. **`permission.evaluate` для shell получает не одну строку, а разобранные
   подкоманды.** Например, `pwd; ls -la` → ресурсы `["pwd", "ls -la"]`.
   Статический `deny` в конфиге сильнее хука: он не вызывает `evaluate`.
6. **`execute.after` можно менять `result`** — не проверено на содержимом, но
   поле доступно и не read-only. Нужен отдельный тест для сообщений
   `frame_lock`/`journal_watch`; сейчас основной канал — `session.prompt`.
7. **Плагин в worktree загружается из файлов проекта.** В изолированном
   проекте агент `spike-worker` нашёлся в worktree сразу. Вложенный git-репозиторий
   (fixture внутри muagba-opencode) сломал тест: worktree создался от родительского
   проекта. Настоящие проекты так не устроены, но фикстуру надо держать отдельно.
8. **`opencode run --worktree` существует.** Может пригодиться HQ для запуска
   сессий координаторов фич без своего инструмента.
9. **TUI-слоты не проверены в CLI.** `session.panel`, `prompt.footer.status`,
   `sidebar.content` описаны в API, но проверить их можно только в интерактивном
   TUI. Это остаётся единственным непроверенным пунктом spike.

## Следствия для порта

- Адаптер клодовских скриптов синтезирует JSON из полей OpenCode:
  `toolName`, `toolInput.path → file_path`, `toolInput.command`, `cwd`.
- Каждый обработчик событий фильтрует по локации и проекту.
- Гейт: `execution.succeeded` → `check.sh` → при красном `session.prompt`;
  хранить карту сессий, счётчик блокировок и признак «остановка ради вопроса».
- Изоляция: инструмент `muagba_dispatch` (worktree + child + move + prompt) —
  рабочий путь. Для HQ → координатор → специалист нужен `subagent_depth: 2`.
- Роли можно регистрировать плагином; в worktree они доступны, потому что
  `.opencode/` едет в репозитории. Но если роль обязана быть доступна до
  загрузки плагина, надёжнее файлы `.opencode/agents/*.md`.
- `journal_watch`, `task_status`, `pipeline_queues`, `night_report` переводятся
  на события/`session.get`, а не на `~/.claude/projects`.
- `permission.evaluate` — основа динамических запретов и ночного режима;
  `guards off` можно сделать маркером, не переписывая `opencode.jsonc`.
