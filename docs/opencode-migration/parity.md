# Паритет с Claude-версией: что перенесено, а что нет

Список честный: у части механики Claude Code в OpenCode нет прямого
эквивалента, и подделывать его ради галочки не нужно. Здесь — где живёт
замена и почему чего-то нет.

| Механика Claude | В OpenCode | Где |
|---|---|---|
| `branch_policy.py` | Образец вызывает плагин: если проект положил `.opencode/hooks/branch_policy.py`, `permission.evaluate` зовёт его на `shell` и применяет `allow`/`ask`/`deny`. Нет файла — нет правила. Статический `deny` политика не ослабляет. | `src/server.ts`, `template/.opencode/hooks/branch_policy.py` |
| `log-agent.sh` + `agent_usage.py` | Плагин сам пишет `agent_start`, `SubagentStart`, `SubagentStop`, `turn` с ролью, моделью, токенами и стоимостью — и для прямого `subagent`, и для `muagba_dispatch`. Проверено журналом e2e: `SubagentStart`/`Stop` для `researcher-light`, `implementer`, `reviewer`. Файловых стенограмм, из которых `agent_usage` считает `requests`/`ctx_max`, у OpenCode нет — сводка остаётся для Claude-совместимости. | `src/server.ts` |
| `log-wait.sh` | `permission.asked` → событие `wait` с `tool`, `class` (через `shell_split.py`) и `agent_type`. `preflight` считает по нему простой; раньше ждал `tool`, которого не было, и видел ноль. | `src/server.ts`, `scripts/preflight.py` |
| `journal_watch.py` | Рост контекста → напоминание `muagba-journal`; после сжатия плагин возвращает путь к `docs/journal/` и инварианты. Отдельный `postcompact`-файл не нужен: выжимку пишет сам OpenCode. | `src/server.ts` |
| `night_status.py` | При `session.created` плагин кладёт в контекст инструкции «ночь» или «подготовка есть, но режим не действует». Человеку — `./.opencode/night-switch status`. | `src/server.ts`, `scripts/night_switch.py` |
| `plugin_scope.py` | Эквивалента нет: в OpenCode нет плагинов и коннекторов Claude, чьи скилы и MCP раздували контекст. | — |
| `pipeline_queues.py` | `--opencode [БД]` читает `~/.local/share/opencode/opencode.db` (сессии, сообщения, вызовы), `--journal` — `agents.jsonl`. Разбор Claude-стенограмм остаётся для проектов на Claude. | `scripts/pipeline_queues.py` |
| `CLAUDE_PROJECT_DIR` в тестах | Совместимость со старым окружением, не операционный путь. Каркас и скилы обязаны знать только `MUAGBA_PROJECT_DIR` — это сторожит `paths.sh`. | `scripts/tests/paths.sh` |

## Что осталось общим

Скрипты `log-agent.sh`, `agent_usage.py`, `log-wait.sh`, `journal_watch.py`,
`night_status.py`, `plugin_scope.py` лежат в `scripts/` и прогоняются тестами:
они нужны Claude-ветке и служат образцом поведения. Плагин OpenCode их не
импортирует — его события идут через `permission.evaluate` и шину сессий.
