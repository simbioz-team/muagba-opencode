# TAGS.md — машинный индекс документации

> Собирается скриптом `rebuild_registries.py` из frontmatter документов.
> Руками не править: правка переживёт ровно до следующей пересборки.
> Пустое поле — прочерк, а не догадка.

| path | scope | type | tier | status | updated | tags | title | summary |
|---|---|---|---|---|---|---|---|---|
| docs/checks.md | product | spec | feature | active | 2026-12-27 | #checks #configuration #ci | Единый механизм проверок MUAGBA | Выбор и запуск проверок, доказательства готовности, совместимость и обновление настроек. |
| docs/constitution.md | product | spec | foundation | active | 2026-12-29 | #foundation #architecture | Конституция MUAGBA | Обязательные принципы продукта и разработки MUAGBA. |
| docs/coordinator-commands.md | product | spec | feature | active | 2026-12-31 | #orchestration #opencode | Адресные команды штаба двум координаторам | Владелец назначает одну основную сессию штаба и две основные сессии координаторов для адресной передачи поручений в режиме managed. |
| docs/decisions/adr-0023-muagba-product-boundary.md | product | adr | foundation | active | 2026-12-25 | #foundation #architecture | ADR-0023. Границы настройки и управления мультиагентной разработкой | Разделение ответственности MUAGBA и подключённых систем. |
| docs/definition-of-done.md | product | spec | foundation | active | 2026-12-25 | #foundation #checks | Критерии готовности MUAGBA | Техническая готовность, подтверждающие результаты и сдача работы. |
| docs/development-pipeline.md | product | spec | feature | active | 2026-12-29 | #checks #orchestration #git #opencode | Визуализация и аудит пайплайна разработки и CI/CD в MUAGBA | Команды чата для просмотра процесса разработки, диагностики настроек и согласованного исправления проблем. |
| docs/orchestration-sidebar.md | product | spec | feature | active | 2026-12-29 | #orchestration #opencode #usage | Панель оркестрации MUAGBA в OpenCode | Задачи сессии, ход работ по шагам, агенты, контекст, расходы и ожидания в боковой панели. |
| docs/permissions-management.md | product | spec | feature | draft | 2026-12-27 | #permissions #opencode #audit | Управление разрешениями MUAGBA | Проект сводного отчёта, сравнения полномочий при обновлении, ручного редактора и проверки полноты переноса правил. |
| docs/permissions-update.md | product | spec | feature | active | 2026-12-30 | #permissions #opencode | Обновление разрешений проекта MUAGBA | Ручной и автоматический запуск, согласование изменений полномочий и безопасный откат. |
| docs/permissions.md | product | spec | feature | active | 2026-12-27 | #permissions #night #opencode | Разрешения MUAGBA | Правила автономной работы, доступа агентов и проверки ночного режима. |
| docs/project-configuration.md | product | spec | feature | active | 2026-12-25 | #configuration #yaml #compatibility | Конфигурация проекта MUAGBA | Контракт загрузки, изменения, проверки и обновления проектных настроек MUAGBA. |
| docs/reference/base-permissions.md | product | reference | feature-derived | active | 2026-12-29 | #permissions #opencode | Базовые разрешения MUAGBA | Состав поставки, причины согласований и запретов, проверочные примеры. |
| docs/reference/check-profile-install.md | product | reference | feature-derived | active | 2026-12-28 | #checks #setup #migration | Установка и обновление профиля проверок | Команды первого запуска, предпросмотра, применения, восстановления и отката. |
| docs/reference/current-implementation.md | product | reference | foundation | active | 2026-12-25 | #foundation #opencode | Действующие технические ограничения MUAGBA | Правила работы с текущими хуками, каркасом и выпуском. |
| docs/reference/migrate-v0.6.1-to-t2610.md | product | reference | feature-derived | active | 2026-12-26 | #diagnostics #migration #compatibility | Переход с MUAGBA v0.6.1 на v0.7.0 | Сравнение эффективных настроек, явная миграция и проверяемый Git-откат. |
| docs/reference/orchestration-panel.md | product | reference | feature-derived | active | 2026-12-29 | #opencode #orchestration #usage | Панель оркестрации — возможности OpenCode и источники данных | Измерение ширины session.panel в OpenCode 2.6.7 и доступность данных для варианта В. |
| docs/reference/permission-audit.md | product | reference | feature-derived | active | 2026-12-27 | #permissions #night #opencode | Разрешения и разбор отказов | Правила YAML, журнал разрешений, отчёты, перенос настроек и откат. |
| docs/reference/runtime-layout.md | product | reference | feature-derived | active | 2026-12-26 | #runtime #worktree | Размещение служебных данных MUAGBA | Области хранения, чтение исторических данных и границы перехода. |
| docs/role-behavior.md | product | spec | feature | active | 2026-12-27 | #agents #evaluation #opencode | Поведение агентов MUAGBA и оценка качества | Общие и ролевые инструкции, независимость суждений, измерение качества и проверка изменений на отложенных заданиях. |
| docs/structure.md | product | spec | foundation | active | 2026-12-27 | #foundation #architecture | Архитектура и структура MUAGBA | Границы подсистем, конфигурация и размещение кода и данных. |
| docs/tech-stack.md | product | spec | foundation | active | 2026-12-25 | #foundation #tech-stack | Технологический стек MUAGBA | Поддерживаемые технологии, версии и требования к зависимостям. |
| docs/update-diagnostics.md | product | spec | feature | active | 2026-12-25 | #diagnostics #migration #compatibility | Диагностика, обновление и откат MUAGBA | Проверяемое обновление MUAGBA в пользовательском проекте с сохранением настроек. |
| docs/workflow.md | product | spec | foundation | active | 2026-12-25 | #foundation #workflow | Порядок разработки MUAGBA | Порядок работы с задачами, проверок, ревью и поставки. |
