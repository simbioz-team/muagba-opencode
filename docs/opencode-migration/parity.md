# Паритет с Claude-версией: что перенесено, а что нет

Список честный: у части механики Claude Code в OpenCode нет прямого
эквивалента, и подделывать его ради галочки не нужно. Здесь — где живёт
замена и почему чего-то нет.

| Механика Claude | В OpenCode | Где |
|---|---|---|
| `branch_policy.py` | MUAGBA запускает один модуль из пакета. Он читает проектный `.opencode/branch-rules.json`, проверяет фактическое назначение пуша и условия слияния в GitHub. Без файла модуль сохраняет прежний запрет явного пуша в `main` / `develop`. Проектные версии скрипта не загружаются; действующие запреты OpenCode не отменяются. | `src/server.ts`, `scripts/branch_policy.py`, [проверка публикации](../../README.md#проверка-публикации) |
| `log-agent.sh` + `agent_usage.py` | Плагин сам пишет `agent_start`, `SubagentStart`, `SubagentStop`, `turn` с ролью, моделью, токенами и стоимостью — и для прямого `subagent`, и для `muagba_dispatch`. Проверено журналом e2e: `SubagentStart`/`Stop` для `researcher-light`, `implementer`, `reviewer`. Файловых стенограмм, из которых `agent_usage` считает `requests`/`ctx_max`, у OpenCode нет — сводка остаётся для Claude-совместимости. | `src/server.ts` |
| `log-wait.sh` | `permission.asked` → событие `wait` с `tool`, `class` (через `shell_split.py`) и `agent_type`. `preflight` считает по нему простой; раньше ждал `tool`, которого не было, и видел ноль. | `src/server.ts`, `scripts/preflight.py` |
| `journal_watch.py` | Рост контекста → напоминание `muagba-journal`; после сжатия плагин возвращает путь к `docs/journal/` и инварианты. Отдельный `postcompact`-файл не нужен: выжимку пишет сам OpenCode. | `src/server.ts` |
| `night_status.py` | При `session.created` плагин кладёт в контекст инструкции «ночь» или «подготовка есть, но режим не действует». Человеку — `./.opencode/night-switch status`. | `src/server.ts`, `scripts/night_switch.py` |
| `plugin_scope.py` | Эквивалента нет: в OpenCode нет плагинов и коннекторов Claude, чьи скилы и MCP раздували контекст. | — |
| `pipeline_queues.py` | `--opencode [БД]` читает `~/.local/share/opencode/opencode.db` (сессии, сообщения, вызовы), `--journal` — `agents.jsonl`. Разбор Claude-стенограмм остаётся для проектов на Claude. | `scripts/pipeline_queues.py` |
| `CLAUDE_PROJECT_DIR` в тестах | Совместимость со старым окружением, не операционный путь. Каркас и скилы обязаны знать только `MUAGBA_PROJECT_DIR` — это сторожит `paths.sh`. | `scripts/tests/paths.sh` |

## Порядок прав в OpenCode (v2.5.1)

Проверено по коду самого OpenCode, не на глаз:

1. `deny` сессии/роли возвращается **до** хука — перебить его нельзя;
2. `deny`, пришедший от плагина, тоже возвращается до хука;
3. `permission.evaluate` получает вычисленный эффект и может его изменить:
   `allow` из хука **перебивает статический `ask`**;
4. если хук вернул `ask`, а человека в сессии нет, решение становится
   `deny` («needs approval, and nobody is present»).

Отсюда: ночной `deny` и `.env` надёжны, `branch_policy` может разрешить пуш
в ветку фичи поверх `ask`, а в автоматическом прогоне неразрешённый `ask`
не висит, а отказывает.

## Что осталось общим

Скрипты `log-agent.sh`, `agent_usage.py`, `log-wait.sh`, `journal_watch.py`,
`night_status.py`, `plugin_scope.py` лежат в `scripts/` и прогоняются тестами:
они нужны Claude-ветке и служат образцом поведения. Плагин OpenCode их не
импортирует — его события идут через `permission.evaluate` и шину сессий.
