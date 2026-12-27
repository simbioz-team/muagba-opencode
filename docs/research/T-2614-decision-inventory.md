# T-2614. Где принимаются решения о доступе

## Повторная проверка A28 и циклы A29

Исходный снимок `5a94f5a` прошёл CI, но на копиях поставки изменение
отдельного правила не всегда меняло решение. В A29 один цикл включает
правки и повторную проверку объединённой ветки. Параллельные проверки
подсистем входят в тот же цикл.

| Где найдено | Источник и условия после переноса | Проверка обоих исходов |
|---|---|---|
| `src/permissions.ts`: повторные допуски `ls-files`, `git -C`, `git -c`, `sed`, refs, дат | `src/permissions/legacy/policy.yaml` (`inspection`) и `shell.yaml` (`patterns`). Удалён второй список дат. Обёртка и внутренняя команда проверяются отдельно | `scripts/tests/legacy-shell-config.test.mjs`: исходная и изменённая поставка, включая `before` и `evaluate` |
| Там же: `rg`, индексация, Ruff, pytest, поля `ps`, ввод Docker | `shell.yaml`: `protectedPath`, `ruffRead`, `pytestExecutable`, `processField`, `dockerInput`. Разбор кавычек, проверка файлов и принадлежности проекта остаются в коде | Там же: защищённая и обычная цель, склейка кавычек, замена поля и режима, разрешённый и посторонний интерпретатор |
| `legacy/settings.ts`: исключение для секретов | `secretExceptions` относится только к последнему компоненту, защищённый родитель сохраняет запрет | Там же: `.env.example` и `.env.local/.env.example` |
| `src/permissions/connection-rules.ts`, `src/permission-sources.ts`: замена подключения | `defaults/connections.yaml` в `src/permissions/`: `changedPlugin`, `unverifiedMcp`, `requireConfirmation`. Устаревший профиль не выдаёт права. Запрет плагина сохраняется, в том числе из поставки | `permission-delegation.test.mjs`, `permission-connections-grouped.test.mjs`: `ask` и `deny` на замене, совпадающий профиль, день и ночь, пересечение источников |
| `src/project-permission-hooks.ts`, `monitor.ts`: предварительная оценка принималась за ответ | Правило вопроса задаёт профиль. Код сверяет факт ответа, вызов, аргументы и идентичность подключения. При отсутствии доказательства согласия возможен повторный вопрос | `project-permissions.test.mjs`, `live-connection-permissions.py`: ответ, отказ, подмена, повтор события, ночной ребёнок |
| `src/managed.ts`, `gate.ts`, `branches.ts`: фиксированные имена веток | Шаблоны `.opencode/branch-rules.json` и маршрут `dispatch-parent` по `scripts/git-publication.json` | `branch.test.mjs`: смена шаблона и `taskPrefix`, чужой маршрут, ошибочная политика |
| `scripts/branch_rules.py`, `delivery.py`, `delivery_hooks.py` | `git-publication.json` и его схема: `allowHeadRead`, `worktreeAddModes`, `worktreeAddFlags`, `additionalPushProtected`. Проверки публикации выполняются при необходимости push | `scripts/test_branch_policy.py`, `scripts/tests/test_delivery.py`: чтение и изменение HEAD, явные режимы, локальная интеграция и отказ публикации |
| `scripts/_common.sh`, `frame_lock.py`, `guard-bash.sh`, `src/permission-hooks.ts` | `src/permissions/defaults/bash-policy.json`: `source`, `owner`, `skipWhenOff`. Выбор владельца для каждой цели. Восстановление проверяет дескрипторы каталогов и файла | `test_bash_policy.py`, `bash-approval.test.mjs`: исходники базы и обычный проект, соседний проект, обычный файл и ссылки |

`legacy-shell-config.test.mjs` дополнительно проверяет один модуль unittest
при двух способах запуска: через `PYTHONPATH` и из подкаталога. В обоих
случаях проверяется путь от корня зарегистрированного дерева. Для Ruff
проверяются подкаталог и раскрываемые списки файлов, для дневного `rg` —
путь от корня, с `./`, абсолютный и через символическую ссылку.
Если `..` следует за ссылкой и приводит к другой цели, проверка
запрашивает подтверждение. Отдельно проверена совместимость масок `rg`
в соседнем дереве.
`bash-approval.test.mjs` проверяет повторную доставку пары `asked/replied`:
после использования ответа `once` тот же идентификатор не даёт нового согласия.

В коде остаются проверки реального пути и состояния Git, идентичности
подключения и ответа, целостности данных и границ изоляции. Прежний
формат MCP `rules: []` по контракту требует вопроса. Правила качества
сборки и очистки неиспользуемых деревьев не участвуют в расчёте
полномочий инструментов.

## Перенос после аудита A14

Пути настроек ниже указаны относительно `src/permissions/` в поставке
плагина. Это настройки обработчиков. Они не образуют дополнительного
уровня проектных файлов. Сценарии с изменённой поставкой проверяются
на временных копиях, где тест меняет только данные и загружает их заново.

| Прежнее место | Источник правила | Доказательство в `scripts/tests/` |
|---|---|---|
| `permissions.ts`, `permission-hooks.ts`, `location-policy.ts`, `policy.ts` | `legacy/policy.yaml`, `legacy/shell.yaml`, `legacy/routine.yaml`: роли, команды, дневные исключения, имена секретов, аргументы Git и Python | `legacy-shell-config.test.mjs`, `legacy-permissions.test.mjs`: снимки прав, замена настроек, некорректные группы и выражения |
| `permission-hooks.ts`: ночное интерактивное действие | `defaults/project.yaml`, `deferAtNight` для V1 и V2 | `project-permissions.test.mjs`: добавление инструмента на копии, в обоих случаях он откладывается до утра |
| `project-permission-hooks.ts`, `project-permissions.ts` | `defaults/project.yaml`: группы инструментов, выбор действия без совпадений, ограничения рабочих деревьев и дополнительные настройки владельца | `project-permissions.test.mjs`: оба обработчика, дневные команды, чужое и своё дерево, принудительное удаление, защита файла и изоляция shell |
| `managed.ts`, `orchestration.ts` | `defaults/delegation.yaml`: прямой запуск, дополнительные запреты исполнителя, исключение родительских разрешений | `permission-delegation.test.mjs`: смена инструментов и наследования, запрет исключения `ask` и `deny`; `orchestrator.test.mjs`: связанная и независимая сессии |
| `connection-rules.ts`, `update.ts`, прежний `permission-sources.ts` | `defaults/connections.yaml`: `trustedFallback` при отсутствии профиля и совпадений, `requireConfirmation` для обязательного вопроса | `permission-delegation.test.mjs`: замена базового `allow` на `deny`, приоритет проектного совпадения и независимый вопрос; `permission-connections-grouped.test.mjs`: замена и отключение сервера |
| `guard-bash.sh`, `cmd_danger.py`, `rm_danger.py`, `worktree_danger.py`, `heavy_guard.py`, `protect-paths.sh` | `defaults/bash-policy.json`: условия блокировки, исключения для артефактов, проверка тяжёлых операций и защищённых путей | `test_bash_policy.py`: изолированная поставка, изменение правил, отказ при повреждении данных |
| `branch_policy.py`, `branch_rules.py`, `delivery.py`, `task_pairs.py`, `push-branch` | `scripts/git-publication.json` от корня репозитория и проектный `.opencode/branch-rules.json`: эффекты проверок, маршруты, типы и имена веток | `scripts/test_branch_policy.py`, `scripts/tests/test_delivery.py` от корня репозитория, проверка синхронизации шаблонов |

### Повторная проверка A22

В `permissions.ts` общий разбор Git допускал `status` даже после удаления
из `gitReview`. В `legacy/shell.yaml` группа `gitGeneric` ограничивает
этот путь остальными командами. Параметры `git log -G/-S`, `git ls-tree
--format` и `rg -g/--glob` проверяют `logOptions`, `treeOptions` вместе
с `gitFormat` и `searchOptions` соответственно. В
`legacy-shell-config.test.mjs` тесты заменяют выражения на несовпадающие
и сравнивают результат со штатным. При добавлении `README` в
`protectedPath` проверяются также `cat README.md` и `git show HEAD:README.md`.

На `ba31d65` запрет `docs_write` в группе MCP превращал `docs_read`
из разрешённого действия в вопрос. В `connection-rules.ts` несовпадение
групп теперь сохраняет решение других файлов. Когда ни один файл не
совпал, `defaults/connections.yaml` задаёт `groupedFallback`.
`permission-connections-grouped.test.mjs` проверяет три эффекта базы,
личный файл, запрет поставки, недоступность сервера и старый `rules: []`;
`permission-delegation.test.mjs` заменяет вопрос запретом на копии.

Удаление `write` из `defaults/project.yaml` снимало проверку пути
`opencode.jsonc`. Схема `defaults/project.schema.json` требует включать
в `tools.writes` все встроенные операции записи. В
`project-permissions.test.mjs` проверены отказ при исключении каждой
операции и поддержка дополнительного инструмента.

`routing.ts` и проверка дочерней сессии в `server.ts` используют группы
`legacy/policy.yaml`. Для автономной диагностики `setup_state.py` читает
`legacy/plugin-readers.generated.json` и сверяет хеш политики. После
правки политики поставщик выполняет `node scripts/plugin-readers.mjs --build`;
проверка без `--build` выявляет расхождения. `orchestrator.test.mjs`
меняет роли и проверяет отказ при недостоверном снимке.
Роль без полного запрета `edit` требует изоляции и итоговой проверки,
даже если она числится читателем. `legacy-shell-config.test.mjs` проверяет
`allow`, частичный запрет, полный запрет и дочернюю сессию владельца.

В `project-permission-hooks.ts` результат `ask` проверки публикации
участвует в решении до запуска команды. `project-permissions.test.mjs`
проверяет один вопрос днём и отложенное действие ночью. В версии 2
`scripts/git-publication.json` заданы `mergeStates`, `mergeDraft`,
`requireKnownRemoteHead` и `prePush`. `test_branch_policy.py` и
`tests/test_delivery.py` в `scripts/` проверяют состояния PR, ветки,
отказ для тегов и работу без `delivery`. Схема и валидатор ограничивают
допустимые значения: разрешить черновик или произвольную ссылку нельзя.
Проверка известной основной ветки `remote/HEAD` распространяется
на прямой push, `push-branch` и установленный хук. Контроль доставки
повторяет отправку того же SHA при смене основной ветки тестового remote.

Для расчёта изменения полномочий MCP `update.ts` вызывает тот же
`profileFallback`, что и обработчик. `permission-update.test.mjs` проверяет:
при существующей проектной группе установка привязки показывает `ask → ask`,
что совпадает с результатом после применения.
В `permission-connections-grouped.test.mjs` проверены 4096 сочетаний:
на каждом из шести уровней либо совпадает `allow`, `ask` или `deny`,
либо совпадения нет. Использован подключённый MCP с проверенной
идентичностью, без независимых ограничений.

### Подтверждение Bash

При `permissionDecision: ask` обработчик запрашивает разовое согласие
на команду в конкретном рабочем каталоге. У запроса `save: []`.
Ночью действие откладывается. Ошибка запуска, тайм-аут, некорректный
непустой ответ или отказ пользователя блокируют выполнение.

`scripts/tests/bash-approval.test.mjs` проверяет ответы до запуска обработчика,
смену вызова и каталога, отказ, ночь и повреждённый ответ. Сквозная проверка
`tests/e2e/permission-questions.test.mjs` запускает OpenCode с временным
проектом и локальной моделью-заглушкой. Для `rmdir probe.data` обычный
файл служит безопасной целью. До исправления команда выполнялась без вопроса.
После исправления проверяются «Один раз», повторная попытка, отказ и случай,
когда OpenCode сам запрашивает подтверждение после проверки Bash.
Если OpenCode не передал данные о нестандартном рабочем каталоге, совпадение
не доказано и вопрос может повториться.

Недоступность, неоднозначное имя и подмена сервера проверяются до выдачи
доверия. Определение принадлежности дерева, канонизация путей и контроль
состояния управляемого прогона остаются в коде. Старый сборщик источников
используется тестами; решение на живом подключении принимает `connection-rules.ts`.

Ниже приведён исторический срез. Примеры воспроизведения относятся к
указанному коммиту до исправлений.

## Повторная проверка после CF-82, 27 декабря 2026

**Критерий единого источника правил не выполнен.** Проверен PR #48,
`ad625a8c859e4b600678481fbd33412fdc3e4a14`. Порядок шести файлов исправлен,
но за пределами этого расчёта остались предметные решения. Например, после
файлового `allow` обработчик V1 может запретить чтение по имени файла,
а V2 при отсутствии совпадения может пропустить локальный инструмент без
дополнительного вопроса MUAGBA.

### Что осталось в коде

Проверены исполняемые пути `src/`, `scripts/`, скрытые каталоги шаблона,
поставляемые копии и точки входа. Для классификации проверялось, откуда
берутся **объект, условие и результат** проверки. Например, если список
ролей хранится в YAML, но для этих ролей TypeScript самостоятельно
запрещает `edit`, правило всё ещё продублировано. Наличие литерала `deny`
в реализации сравнения приоритетов само по себе дефектом не считается.

| Где смотреть в `ad625a8` | Предметное решение | Когда действует |
|---|---|---|
| `src/permission-hooks.ts:389–401` | Запрет чтения `.env` и `.env.*` с исключением `.env.example` | Прежний обработчик при активной защите. Повторяет часть шаблона JSONC. |
| `src/permission-hooks.ts:310,408–426`, `src/location-policy.ts:172–176` | Читателям запрещено редактирование; `general`, `explore`, `plan` получают дополнительные права shell. При проверке Location есть отдельное распознавание ролей. | V1. `legacy/policy.yaml` уже содержит `readers`, `readerRules` и базовые команды. |
| `src/permission-hooks.ts:265–320,334–357`, `src/permissions.ts:339–465,653–729` | Особый допуск проверенного Python, повторные вопросы для обёрток и аргументов Git, Docker, `rg`, команды диагностики, публикация от `build` | V1, с условиями по режиму, каталогу, профилю и состоянию JSONC. Некоторые проверки только журналируются при `auditShellRechecks`. |
| `src/project-permission-hooks.ts:17–19,113–117,142–147,198–201` | Статический список локальных инструментов, разрешение дневных штатных команд по умолчанию, ограничения перемещения, создания и удаления деревьев | V2. При отсутствии совпадения `monitor.ts:108` пропускает решение без истории совпадений, после чего действует выбор обработчика. |
| `src/project-permission-hooks.ts:51–57,100–105,130–138` | Встроенный перечень настроек, которые меняет только владелец, наряду с проектным списком защищённых путей | V2. Разделить перечень объектов и обязательную техническую защиту от самостоятельной выдачи прав. |
| `src/managed.ts:199–200`, `src/orchestration.ts:201–207`, `src/server.ts:438–441` | Запреты `subagent`, `muagba_run`, `muagba_dispatch` для управляемого исполнителя; отдельное ограничение прямого делегирования | Управляемый прогон. Не переносить вывод на всех дочерних агентов. |
| `src/permissions/connection-rules.ts:178–216,244–263` | Подключённый идентифицированный MCP без правил может получить `allow` при отсутствии файлового совпадения. Отключённый получает `deny`, недоказанное доверие требует вопроса. | Список обязательных подтверждений уже в `defaults/connections.yaml`. Отделить выбор базового допуска от проверки идентичности. |
| `scripts/branch_policy.py:76–116,157–192,291–339`, `scripts/branch_rules.py:430–432` | Запрет составной публикации, вопрос без `delivery.base`, допуск проверенного маршрута, запрет прямых операций с refs в строгом режиме | Маршрут и ветки читаются из конфигурации. V2 использует только запрет проверяющего скрипта, прежний путь учитывает также `ask` и `allow`. |
| `scripts/guard-bash.sh:46–89,188–205,222–248`, `scripts/cmd_danger.py:63–88`, `scripts/worktree_danger.py:78–102` | Опасные удаления, `chmod`, force push, reset, clean; перечень каталогов и расширений, исключённых из вопроса об удалении | Вне V2, если защита включена. Список тяжёлых команд уже берётся из настроек. |
| `template/.opencode/push-branch:12–26`, `scripts/delivery.py:105–109`, `scripts/task_pairs.py:261,316–331`, `scripts/delivery_hooks.py:29–32` | Повтор имён защищённых веток и допустимых типов, ограничения публикации | Обёртки поставки, прежний маршрут и отдельно устанавливаемые Git-хуки. Копии `sync/` не считать новыми независимыми правилами. |

**Отдельный дефект передачи вопроса.** `guard-bash.sh:30–39` выводит JSON
`permissionDecision: ask` с кодом 0. `src/permission-hooks.ts:131–145`
обрабатывает только код 2 и не передаёт этот вопрос дальше. В отличие от него,
`scripts/preflight.py:190–202` читает JSON. Воспроизведено на игнорируемом Git
файле: Bash выдал `ask`, обработчик `before` завершился без вопроса, файл
остался на месте. Это не доказывает, что другой обработчик или OpenCode
разрешит удаление. Проверять отдельно от повторных запросов.

**Граница переноса.** Оставить в коде проверку реального пути и SHA,
распознавание ресурсов, проверку привязки сервера и достоверности данных,
объединение результатов разных ресурсов и изоляцию процесса. Настраиваемые
списки, обязательные запреты и условия допусков перенести в их собственные
источники с защитой от изменения агентом. Для каждой строки проверить
разрешённый и запрещённый случай, смену конфигурации без правки кода
и совпадение объяснения с фактическим результатом. До этого T-2614 не принимать.

### Результаты контрольных примеров

| Сценарий | Расчёт файлов | Результат обработчика |
|---|---|---|
| V1, `build`, чтение `.env.local` / `.env.example` | `allow` для обоих | `deny` / `allow` |
| V1, редактирование `sample.txt`, `reviewer` / `build` | `allow` для обоих | `deny` / `allow` |
| V2, `execute` / неизвестный инструмент | Нет совпадений, исходный `ask` | 0 / 1 дополнительный вопрос MUAGBA |
| V2, `opencode_session_move` | `allow` | Отказ до вызова инструмента |

При повторной проверке прошли также 76 тестов Node.js (разрешения,
ветки, ночь, оркестрация), 30 тестов `scripts.test_branch_policy`,
10 тестов `scripts.tests.test_template_permissions` и проверка синхронизации.
Тесты существующего поведения не доказывают отсутствие предметных правил:
например, `scripts/tests/project-permissions.test.mjs:154–181` прямо
проверяет дополнительные запреты V1.

### Воспроизведение без выполнения инструментов

Запустить блок из корня проверяемого коммита через `node --input-type=module`
с установленными зависимостями проекта. Используются настоящие обработчики
с подставными событиями и временной политикой. Команды, чтение `.env`,
редактирование и перемещение сессии не выполняются. `allow` здесь означает
отсутствие препятствия со стороны проверенного обработчика. Внешний
OpenCode может принять другое решение.

```js
import assert from "node:assert/strict"
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from "node:fs"
import {execFileSync} from "node:child_process"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {createPermissionHooks} from "./src/permission-hooks.ts"
import {registerProjectPermissions} from "./src/project-permission-hooks.ts"
import {policyForLaunch,resolveOperation} from "./src/permissions/decision.ts"
import {createMonitor} from "./src/permissions/monitor.ts"

const root=mkdtempSync(join(tmpdir(),"t2614-a14-"))
const dir=join(root,".muagba/permissions")
mkdirSync(dir,{recursive:true})
writeFileSync(join(dir,"base.yaml"),`version: 1
allow: [{read: '*'}, {edit: '*'}, {tool: opencode_session_move}]
`)
const policy=policyForLaunch(root,"day")
assert.ok(policy.layers)
const opts={root,main:root,pluginRoot:process.cwd(),night:()=>false,mode:"day",
  metadata:()=>({}),write:()=>{},defer:()=>assert.fail("unexpected defer")}
const v1=createPermissionHooks({}, {...opts,projectMode:false,permissions:{version:1,profiles:[]},
  templatePermissions:[],compiledPermissions:()=>false,invalidPolicy:()=>false,
  nightMode:opts.night,sessionAgent:()=>undefined,noteMorning:opts.defer,logEvent:()=>{}})
const check=createMonitor({...opts,...policy,projectMode:false}).evaluate(v1.evaluate)
for(const [agent,action,path,expected] of [
  ["build","read",".env.local","deny"],["build","read",".env.example","allow"],
  ["reviewer","edit","sample.txt","deny"],["build","edit","sample.txt","allow"]
]){
  const file=await resolveOperation(policy.layers,action,[path],agent)
  assert.equal(file.effect,"allow")
  const event={agent,action,resources:[path],sessionID:"test",effect:"allow"}
  await check(event)
  assert.equal(event.effect,expected)
  console.log("V1",agent,action,path,file.effect,event.effect)
}
const hooks={}
const hook=(name,fn)=>{hooks[name]=fn}
let questions=0
await registerProjectPermissions({session:{hook},tool:{hook},shell:{hook},
  permission:{hook,assert:()=>questions++}}, {...opts,
  monitor:createMonitor({...opts,...policy,projectMode:true}),
  policy:{version:2,allow:[],ask:[],deny:[]}})
for(const [tool,expected] of [["execute",0],["fixture_unknown",1],["opencode_session_move","deny"]]){
  const file=await resolveOperation(policy.layers,tool,["*"],"build")
  assert.equal(file.effect,expected==="deny"?"allow":"ask")
  const before=()=>hooks["execute.before"]({tool,sessionID:"test",agent:"build",input:{}})
  questions=0
  if(expected==="deny") await assert.rejects(before(),/меняет координатор/)
  else {await before();assert.equal(questions,expected)}
  console.log("V2",tool,file.effect,expected==="deny"?"deny":`questions=${questions}`)
}

// Синтетическая команда передаётся только как строка на анализ.
execFileSync("git",["init","-q",root])
mkdirSync(join(root,".opencode"),{recursive:true})
writeFileSync(join(root,".gitignore"),"probe.data\n")
writeFileSync(join(root,"probe.data"),"test\n")
const command="rm probe.data"
const json=execFileSync("bash",[join(opts.pluginRoot,"scripts/guard-bash.sh")],{
  cwd:root,env:{...process.env,MUAGBA_PROJECT_DIR:root,MUAGBA_PLUGIN_ROOT:opts.pluginRoot},
  input:JSON.stringify({tool_name:"Bash",tool_input:{command},cwd:root}),encoding:"utf8"})
assert.equal(JSON.parse(json).hookSpecificOutput.permissionDecision,"ask")
await v1.before({sessionID:"test",agent:"build",tool:"shell",input:{command}})
assert.ok(existsSync(join(root,"probe.data")))
console.log("Bash ask; V1 before completed; probe.data intact")
```

## Исходный срез до CF-82

27 декабря 2026. Срез исходников MUAGBA `3f23ac3`, OpenCode `v2.6.7`.
Номера строк относятся к этому срезу. Реестр фиксирует достижимость
по исходникам. Он не подтверждает, что конкретная версия была загружена
в каждой из [27 исследованных сессий](permissions-audit-v0.7.3.md).
Результат `permission.evaluate`, разрешение инструмента и успех операции
Git — разные события.

## OpenCode: до и после плагина

1. [Источники конфигурации](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/config.ts#L426-L441)
   включают глобальные, явные, проектные, `.opencode`, переданные при запуске
   и управляемые настройки. К [общим правилам добавляются агентские](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/config/plugin/agent.ts#L63-L103),
   затем [правила сессии](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L235-L239).
   [Последнее совпадение](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission/policy.ts#L105-L147)
   побеждает для одного ресурса. Между ресурсами сильнее запрет, затем вопрос.
   Поэтому обычный запрет агента сам по себе не гарантирует обязательную границу.
2. [Итоговый нативный и управляемый запреты](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L254-L299)
   могут остановить вызов до хука. Согласие учитывается до хука, если среда
   допускает его применение. Входной `allow` не указывает причину. Плагин
   может вернуть `ask`; автоматического второго применения согласия нет.
   [Управляемые ограничения](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/managed-policy.ts#L53-L100)
   могут исключить сохранение и применение. Найденная в хранилище запись
   сама по себе не доказывает допустимость её использования.
3. [Ответ `always`](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission.ts#L429-L445)
   сохраняет непустой `save`, [ключ](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/permission/sql.ts#L12-L19)
   содержит проект, действие и шаблон. Сервис повторно проверяет ожидающие
   вопросы, кроме обязательных. Не гарантировать закрытие окна другой Location.
   [Дочерняя сессия](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session.ts#L323-L352)
   без явно заданных правил наследует правила сессии родителя при создании.
4. [Shell](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/shell/permissions.ts#L37-L61)
   проверяет выделенные команды, сохранить может префиксы.
   [Файловый доступ](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/file-access.ts#L262-L334)
   может потребовать отдельного подтверждения внешнего каталога, с охватом
   до корня проекта. [Инструмент MCP](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/mcp.ts#L105-L108)
   использует имя действия и `*`. Проверять реальный шаблон каждого запроса.

## MUAGBA: источники, условия и назначение после переноса

Пути в первой таблице относительно `src/`. При переносе оставить в коде
распознавание, проверку фактов, изоляцию и отказ при недостоверном вводе.
Предметные условия допуска должны ссылаться на конкретные настройки.

| Точка решения | Действующее условие и результат | Что изменить или сохранить |
|---|---|---|
| `server.ts:74–92,190–247,587–595` | Основной `.opencode/permissions.json` V2 выбирает проектные хуки, V1 и отсутствие — прежние. Ошибка блокирует. Монитор оборачивает оба пути. | Выбор политики перенести в permissions. Не объявлять старый механизм выключенным по наличию YAML. |
| `permissions/layers.ts:51–105,136–189` | Без проектного `base.yaml` слои не активны. Поставка (база, роль, режим), база проекта, подключение, роль, режим, личное при результате кроме deny. Группы по фактическому эффекту. | Личное allow способно перекрыть ask. Отделить обязательные требования и предел проекта. |
| `permissions/decision.ts:16–67` | Вызов, этапы shell, оба пути переноса файла. Обязательная граница подключения, неоднозначная команда → ask, настройки политики защищены. Сохраняется одно сильнейшее решение. | Хранить причины всех ресурсов, запрет подмены путей оставить в коде. |
| `permissions/monitor.ts:7–10,58–139`, `permissions/live-saved.ts:9–30`, `permissions/saved.ts:67–99` | Два этапа проверки. Дневной YAML ask может быть закрыт по живому сервису; отдельные условия для V2. Составной shell не подтверждается этим адаптером. Неудача запроса возвращает false. | Отличать отказ, недоступность и несовпадение. Проверять допустимость согласия для всех обязательств. Снимок только для справки. |
| `permissions/connection-rules.ts:94–96,167–258`, `permissions/connection-hooks.ts:27–46` | Профиль проекта, прежние запреты, поставка, доступность и идентичность, `defaults/connections.yaml`, JSONC. Отключение, коллизия имени и ошибка → deny; недоказанное доверие → ask. Плагин может добавить ограничение. | Различать отсутствие правил и `rules: []`. Условия доверия из настроек, техническая проверка идентичности обязательна. |
| `permissions/launch-profile.ts:47–52`, `night.ts:6–110`, `permission-hooks.ts:309–387` | Профиль ограничивает, ошибка → deny. `night/base.json`, настройки деревьев, утверждение роли и ресурса, дата и SHA. Нерешённое откладывается. V2 не использует `nightAllowed` как V1. | Не переносить дневное согласие на ночное исключение. Проверить обе схемы отдельно. |
| `config.ts:7–26`, `permission-hooks.ts:53–108,169–239,389–405` | Дневной `guardsOff` пропускает часть старых защит, не весь монитор. Настройки подключений, `.env` с исключением, проверка после операции. | Централизовать применимость и пути. Развести блокировку до вызова и восстановление после. |
| `permissions.ts:12–118,120–544,546–740`, `permission-hooks.ts:240–321,408–428`, `routine-shell.ts:6–17` | V1 профили запуска, доверенный SHA, роли, `legacy/{policy,routine}.yaml`, ограничения читателей, дополнительные проверки Python, Git, Docker, каталогов и обёрток. | Списки команд, ролей и исключений в конфигурацию. Разбор аргументов и проверка SHA остаются механизмами. |
| `policy.ts:11–57,69–140,175–222`, `permission-hooks.ts:257–295,334–377` | Публикация: полная команда, cwd, роль, назначение, шаблон, ответ Python. В отдельных случаях меняет ask на allow или обратно. | Один источник условий Git, показывать основание изменения. Проверить цепочки PR и соседние деревья. |
| `project-permissions.ts:5–120`, `project-permission-hooks.ts:25–84,97–223` | V2 учитывает границы дерева, одноразовое указание, локальные инструменты, routine, protected_path, ограничения move/remove. Из ответа Git учитывается deny. Дополнительный `muagba_project_operation` имеет `save: []`. | Зафиксировать различия с V1. Для такого вопроса постоянного согласия не возникает. Проверить подавление второго окна по идентичности вызова. |
| `managed.ts:118–212,237–264`, `server.ts:422–441,484–531,623–653`, `branches.ts:292–346` | Управляемый исполнитель теряет родительские allow при V1/V2, получает запреты дальнейшего делегирования. Прямой dispatch создаёт сессию иначе. Проверки ветки, изоляции и координатора. | Ролевые ограничения декларировать. Лимиты и состояние прогона оставить оркестрации. Сравнить обычный и управляемый запуск проверок. |
| `location-policy.ts:47–230` | Зарегистрированное дерево, проект, плагин, роль и проверка после перемещения. Без канонической политики подготовка пропускается. | Убрать повтор классификации читателей из regex и YAML. Проверку фактического назначения сохранить. |
| `permissions-config.ts:61–169`, `permissions/service.ts:68–77`, `diagnostics/index.ts:371–408` | Генерация JSONC, объяснение до среды и частичные проверки профиля. `permission-sources.ts:61–103` — прежний генератор, живой вызов не установлен. | Разделить поставку, расчёт и наблюдаемый итог. Не приписывать генератору финальное решение. |
| `permissions/update-command.ts:55–135`, `permissions/update.ts:141–187`, `permissions/update-store.ts:18–39` | Разовый startup, `pending` учитывает версию даже при нуле файлов. Совместимый план может получить `applied`. Отдельная защита пути записи. | Для T-2617 сверять готовность, контекст, фактическое содержимое и загруженную версию. Порядок событий 27 декабря остаётся гипотезой. |

### Скрипты и поставка

Пути скриптов относительно `scripts/`, шаблоны от корня репозитория.

| Точка решения | Действующее условие и результат | Граница переноса |
|---|---|---|
| `template/opencode.jsonc:4–170` | Общий allow, отдельные ask для внешних каталогов и публикации, запреты секретов и опасных команд. | Нативное правило force шире исключения Python. Сверить смысл до генерации, сохранять порядок и ручные записи. |
| `_common.sh:61–116`, `protect-paths.sh:8–66`, `guard-bash.sh:95–177,210–225`, `template/.opencode/protected-paths.txt:10–40` | `policy-paths.txt` добавляется всегда, запасной список при отсутствии проектного различается для файла и shell. Исключения и однократная запись проверяются по-разному. | Общие списки и смысл исключений; отдельно проверить ссылки и вычисляемую цель. |
| `guard-bash.sh:30–93,179–249`, `cmd_danger.py:21–103`, `heavy_guard.py:30–79`, `rm_danger.py:28–76`, `worktree_danger.py:60–109` | Удаление, блокировки, тяжёлые процессы, повреждение деревьев. При части удалений Bash выводит JSON ask и exit 0. `src/permission-hooks.ts:131–160` проверяет только exit 2. | В этом адаптере вопрос теряется. Ввести проверяемый контракт эффекта и ошибки. Не считать другой нативный вопрос доказательством работы Bash. |
| `shell_split.py:52–149`, `write_targets.py:83–209`, `rm_targets.py:32–51`, `frame_lock.py:207–283`, `project-sandbox.py:11–69` | Разбор целей, восстановление закреплённых блоков после операции, отдельная изоляция V2. | Сохранить механизмы, правила выбора защищаемых объектов вынести. |
| `branch_guard.sh:20–35`, `branch_rules.py:96–125,242–280,400–462`, `template/.opencode/branch-rules.json:3–18` | Имя ветки и схема delivery. Без файла действуют другие пути проверки. | Источник имён и маршрутов — Git. Не путать создание с публикацией. |
| `branch_policy.py:62–132,153–192,262–339` | Назначение push, remote, защищённые ветки, PR base, merge SHA и проверки. Непроверенный маршрут PR → ask. | Предметные ограничения и резервные списки централизовать. Не приравнивать Git dry-run к прохождению pre-push. |
| `template/.opencode/push-branch:12–26`, `template/.opencode/land:55–59`, `task_pairs.py:261–331,384–405`, `delivery.py:31–206`, `delivery_hooks.py:11–74` | Старый маршрут и delivery различают типы веток, порог отправки и защищённые имена. Устанавливаемые Git-хуки требуют отдельные условия ref и SHA. | Устранить расхождения списков. Сохранить проверки SHA, фактического remote и блокировки. Установка хуков требует проверки на месте. |
| `night_rules.py:25–46`, `template/.opencode/opencode-night:43–84`, `night_switch.py:52–100`, `gate-check.sh:94–107,349–382` | Старый генератор, проверка запуска, переключение режима и проверка качества. | Вызов старого генератора из текущего launcher не установлен. Не считать каждую диагностическую проверку решением доступа. |

## Что ещё доказать при реализации

Регрессии: сравнить V1, V2 и проект без профиля, включая ошибку адаптера,
составной вызов, перенос файла, обязательный вопрос, запрет до хука,
смену Location, наследование дочерней сессии, одновременные вопросы,
наличие Git-хуков и снимок после отзыва. Для каждой строки реестра связать
конкретное правило, положительную и отрицательную проверку с итогом исполнения.
Отдельно проверять потерю `ask` и появление лишнего `ask`. Полнота переноса
до независимой приёмки остаётся открытой.
