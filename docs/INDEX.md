# Индекс документации

> **Главный инструмент навигации.** Читайте этот файл первым перед любой
> работой с документами.
>
> Порядок: `AGENTS.md` (всегда) → `INDEX.md` (по задаче) → конкретные файлы
> (только нужные).
>
> Собирается скриптом `rebuild_registries.py`. Руками не править.

## Счётчики

| Раздел | active | draft | deprecated | superseded | archived | — | Всего |
|---|---|---|---|---|---|---|---|
| (корень) | 7 | 0 | 0 | 0 | 0 | 0 | 7 |
| docs | 15 | 1 | 0 | 0 | 0 | 0 | 16 |
| **Итого** | **22** | **1** | **0** | **0** | **0** | **0** | **23** |

## Документы

| Документ | Тип | Tier | Статус | Summary | Теги |
|---|---|---|---|---|---|
| [Единый механизм проверок MUAGBA](checks.md) | spec | feature | active | Выбор и запуск проверок, доказательства готовности, совместимость и обновление настроек. | #checks #configuration #ci |
| [Конституция MUAGBA](constitution.md) | spec | foundation | active | Обязательные принципы продукта и разработки MUAGBA. | #foundation #architecture |
| [Адресные команды штаба двум координаторам](coordinator-commands.md) | spec | feature | active | Владелец назначает одну основную сессию штаба и две основные сессии координаторов для адресной передачи поручений в режиме managed. | #orchestration #opencode |
| [ADR-0023. Границы настройки и управления мультиагентной разработкой](decisions/adr-0023-muagba-product-boundary.md) | adr | foundation | active | Разделение ответственности MUAGBA и подключённых систем. | #foundation #architecture |
| [Критерии готовности MUAGBA](definition-of-done.md) | spec | foundation | active | Техническая готовность, подтверждающие результаты и сдача работы. | #foundation #checks |
| [Визуализация и аудит пайплайна разработки и CI/CD в MUAGBA](development-pipeline.md) | spec | feature | active | Команды чата для просмотра процесса разработки, диагностики настроек и согласованного исправления проблем. | #checks #orchestration #git #opencode |
| [Панель оркестрации MUAGBA в OpenCode](orchestration-sidebar.md) | spec | feature | active | Задачи сессии, ход работ по шагам, агенты, контекст, расходы и ожидания в боковой панели. | #orchestration #opencode #usage |
| [Управление разрешениями MUAGBA](permissions-management.md) | spec | feature | draft | Проект сводного отчёта, сравнения полномочий при обновлении, ручного редактора и проверки полноты переноса правил. | #permissions #opencode #audit |
| [Обновление разрешений проекта MUAGBA](permissions-update.md) | spec | feature | active | Ручной и автоматический запуск, согласование изменений полномочий и безопасный откат. | #permissions #opencode |
| [Разрешения MUAGBA](permissions.md) | spec | feature | active | Правила автономной работы, доступа агентов и проверки ночного режима. | #permissions #night #opencode |
| [Конфигурация проекта MUAGBA](project-configuration.md) | spec | feature | active | Контракт загрузки, изменения, проверки и обновления проектных настроек MUAGBA. | #configuration #yaml #compatibility |
| [Базовые разрешения MUAGBA](reference/base-permissions.md) | reference | feature-derived | active | Состав поставки, причины согласований и запретов, проверочные примеры. | #permissions #opencode |
| [Установка и обновление профиля проверок](reference/check-profile-install.md) | reference | feature-derived | active | Команды первого запуска, предпросмотра, применения, восстановления и отката. | #checks #setup #migration |
| [Действующие технические ограничения MUAGBA](reference/current-implementation.md) | reference | foundation | active | Правила работы с текущими хуками, каркасом и выпуском. | #foundation #opencode |
| [Переход с MUAGBA v0.6.1 на v0.7.0](reference/migrate-v0.6.1-to-t2610.md) | reference | feature-derived | active | Сравнение эффективных настроек, явная миграция и проверяемый Git-откат. | #diagnostics #migration #compatibility |
| [Панель оркестрации — возможности OpenCode и источники данных](reference/orchestration-panel.md) | reference | feature-derived | active | Измерение ширины session.panel в OpenCode 2.6.7 и доступность данных для варианта В. | #opencode #orchestration #usage |
| [Разрешения и разбор отказов](reference/permission-audit.md) | reference | feature-derived | active | Правила YAML, журнал разрешений, отчёты, перенос настроек и откат. | #permissions #night #opencode |
| [Размещение служебных данных MUAGBA](reference/runtime-layout.md) | reference | feature-derived | active | Области хранения, чтение исторических данных и границы перехода. | #runtime #worktree |
| [Поведение агентов MUAGBA и оценка качества](role-behavior.md) | spec | feature | active | Общие и ролевые инструкции, независимость суждений, измерение качества и проверка изменений на отложенных заданиях. | #agents #evaluation #opencode |
| [Архитектура и структура MUAGBA](structure.md) | spec | foundation | active | Границы подсистем, конфигурация и размещение кода и данных. | #foundation #architecture |
| [Технологический стек MUAGBA](tech-stack.md) | spec | foundation | active | Поддерживаемые технологии, версии и требования к зависимостям. | #foundation #tech-stack |
| [Диагностика, обновление и откат MUAGBA](update-diagnostics.md) | spec | feature | active | Проверяемое обновление MUAGBA в пользовательском проекте с сохранением настроек. | #diagnostics #migration #compatibility |
| [Порядок разработки MUAGBA](workflow.md) | spec | foundation | active | Порядок работы с задачами, проверок, ревью и поставки. | #foundation #workflow |
