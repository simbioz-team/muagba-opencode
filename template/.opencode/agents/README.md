# Роли этого проекта

Базовые роли (`implementer`, `reviewer`, `researcher`, ...) приходят с
плагином `muagba-opencode`. Сюда кладутся роли, специфичные для проекта.

Приоритет: `managed` → флаг `--agent` → `.opencode/agents/` (здесь) →
`~/.config/opencode/agents/` → роль плагина. Файл с тем же ID перекрывает
плагинную роль.

Пример:

```markdown
---
description: Пишет и проверяет миграции схемы
mode: subagent
model: provider/model#high
permissions:
  - action: edit
    resource: "*"
    effect: allow
---
<инструкции>
```

Модель и variant — необязательны. Без `model` роль наследует модель
родительской сессии.
