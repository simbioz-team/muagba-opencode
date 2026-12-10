# Spike: OpenCode hooks and orchestration

Проверяем, что механика базы переносится на OpenCode V2.

Тестовый проект — `fixture/`. Плагин — `fixture/.opencode/plugins/spike.ts`.
Журнал — `fixture/.opencode/logs/spike.log`.

## Запуск

```bash
cd fixture
opencode run --model ds-opencode/deepseek-flash "Read hello.txt"
```

## Что проверяем

| # | Проверка | Как смотреть |
|---|---|---|
| S3 | `execute.before` блокирует `write`/`edit`/`shell` | журнал + ответ модели |
| S3 | `execute.after` видит `input`, `status`, `error` | журнал |
| S4 | `permission.evaluate` ставит `deny` | журнал |
| S5 | `execution.succeeded` + `session.prompt` дают новый ход | журнал + второй ответ |
| S6 | сабагент: `parentID`, `agent`, глубина 2 | журнал |
| S7 | worktree: `session.create` + `session.move` + `session.prompt` | отдельный тест |
| S8 | `agent`/`skill`/`command` transforms | список агентов, `/spike-command` |

## Маркеры

- `.opencode/spike-gate` — включает гейт на `execution.succeeded`.
- `.opencode/spike-gate-count` — сколько раз гейт уже сработал.
