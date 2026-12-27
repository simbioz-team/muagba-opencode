# T-2614. Проверка проекта правил до реализации

Модель для обсуждения, 27 декабря 2026. Здесь проверяются решения над уже
распознанными условиями. Модель не разбирает shell, не подключается к MCP,
не использует реальные согласия и не заменяет проверку OpenCode.

## Контрольные примеры 0.7.3

На `3f23ac3` с зависимостями из `package-lock.json` выполнить из корня
репозитория первый блок командой `node --input-type=module`. Каталог с
синтетическими данными должен быть отдельным для каждого примера.
Полученные ответы — только результат `resolveOperation` до остальных хуков.

| Проект | Роль | Личное | 0.7.3 | По решению от 27 декабря |
|---|---|---|---|---|
| обычный deny | allow | — | allow | allow |
| ask | — | allow | allow | allow |
| deny | — | allow | deny | allow |
| allow | deny | allow | deny | allow |

Первый пример соответствует [согласованной модели](T-2614-permissions.md):
роль может изменить обычное решение. Обязательный запрет проверяется отдельно.
В старой схеме `ask` не имеет отдельного признака обязательности в группе
YAML. Во втором примере действует только порядок файлов, включая личный.
Обязательное подтверждение среды проверяется отдельно.

```js
import {loadLayers} from './src/permissions/layers.ts'
import {resolveOperation} from './src/permissions/decision.ts'
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs'
import {dirname} from 'node:path'
for (const [base,role,local] of [['deny','allow',null],['ask',null,'allow'],
    ['deny',null,'allow'],['allow','deny','allow']]) {
  const root=mkdtempSync('node_modules/.t2614-')
  for (const [p,e] of [['permissions/base',base],['permissions/roles/build',role],
      ['local/permissions',local]]) if (e) {
    const path=root+'/.muagba/'+p+'.yaml'
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,`version: 1\n${e}:\n  - read: sample\n`)
  }
  const d=await resolveOperation(loadLayers(root,'day'),'read',['sample'],'build')
  console.log({base,role,local,result:d.effect})
}
```

## Проверка границ

Запустить блок Python 3 без оптимизации. `native` — решение, переданное
OpenCode на наблюдаемом этапе. `saved` означает, что сервис подтвердил
совпадение всех условий для данного ресурса. `consent` — обычный вопрос,
для которого политика допускает сохранённое согласие, `mandatory` — вопрос
при каждом вызове. Эти имена обозначают условия модели, не синтаксис YAML.
Для обычных правил передаются совпадения в порядке применения. Последнее
задаёт решение проекта. Далее учитываются только применимые ограничения.

```python
from itertools import product

def resource(native, limits, saved, enforceable=True):
    results = [native]
    for rule in limits:
        if rule == 'mandatory':
            results.append('ask' if enforceable else 'deny')
        elif rule == 'consent':
            results.append('allow' if saved else 'ask')
        else:
            results.append(rule)
    return max(results, key=['allow', 'ask', 'deny'].index)

def operation(items, night):
    if not items or 'deny' in items:
        return 'deny'
    if 'ask' in items:
        return 'defer' if night else 'ask'
    return 'allow'

effects = ['allow','ask','deny']
flags = [False,True]
def project(matches):
    return matches[-1] if matches else 'consent'

assert project(['deny','allow']) == 'allow'
assert resource('allow',[project(['deny','allow']),'deny'],True) == 'deny'
assert resource('allow',[project(['allow']),'mandatory'],True) == 'ask'
assert resource('allow',['mandatory'],True,False) == 'deny'
assert operation([],False) == operation([],True) == 'deny'
assert resource('allow',[project(['consent','allow'])],False) == 'allow'
assert resource('allow',[project(['deny','consent'])],False) == 'ask'
assert resource('allow',[project(['deny'])],True) == 'deny'
assert resource('allow',[project([])],True) == 'allow'
assert operation([resource('allow',['consent'],s) for s in [True,False]],False) == 'ask'
count = 0
for native,limits,saved,night,other,enforceable in product(
        effects, product(['allow','consent','mandatory','deny'], repeat=4),
        flags, flags, effects, flags):
    # Итог шести файлов, обязательная граница, идентичность, внешняя политика.
    # other — независимо проверенный второй ресурс или этап команды.
    first = resource(native,limits,saved,enforceable)
    result = operation([first,other],night)
    assert result == operation([other,first],night)
    if 'deny' in (native,other,*limits) or ('mandatory' in limits and not enforceable):
        assert result == 'deny'
    elif ('ask' in (native,other) or 'mandatory' in limits
          or ('consent' in limits and not saved)):
        assert result == ('defer' if night else 'ask')
    else:
        assert result == 'allow'
    count += 1
print('decisions',count)

def status(conflict,complete,changed,approved,same,loaded):
    if conflict: return 'conflict'
    if not complete: return 'partial'
    if changed:
        if not same: return 'recalculate'
        if not approved: return 'pending'
        return 'apply'
    return 'current' if loaded else 'reload'

cases = list(product(flags,repeat=6))
for args in cases:
    conflict,complete,changed,approved,same,loaded = args
    state = status(*args)
    assert (state == 'current') == (not conflict and complete and not changed and loaded)
    assert (state == 'apply') == (not conflict and complete and changed and approved and same)
print('update plans',len(cases))
assert [status(False,*row) for row in [
    (False,False,False,True,True), (True,True,False,True,True),
    (True,True,False,True,True), (True,True,True,True,False),
    (True,False,False,True,False), (True,False,False,True,True)
]] == ['partial','pending','pending','apply','reload','current']
```

`enforceable` означает наличие механизма, гарантирующего свежее подтверждение,
а не присутствие человека. Ночью исправный механизм откладывает вопрос.
Если механизм недоступен либо ресурсы не удалось определить, исполнение
блокируется. Для инструмента без адресуемой цели должен быть известен
явный ресурс из его контракта, например `*` для MCP.

Вторая часть моделирует только изменения полномочий. `same` проверяет
неизменность согласованного плана перед записью; `loaded` означает сверку
загруженной политики с актуальным расчётом. `apply` разрешает начать запись,
успех требует отдельной проверки. Для случая позднего MCP ожидаем
`partial → pending → pending` при отмене, затем `apply → reload → current`
после согласования и успешной сверки. Ошибки записи, гонки, отзыв согласия,
достоверность исходных фактов и восстановление после сбоя требуют стенда.

## Результаты 27 декабря 2026

Первый вариант модели допускал пустой набор ресурсов и не различал
недоступный механизм обязательного подтверждения. После замечаний ревью
добавлены два запрета и контрольные примеры. Повторный запуск: 18 432
сочетания решений и 64 сочетания условий обновления, все утверждения
выполнены. Это проверка конечной модели, без оценки полноты реальных входов.

На OpenCode 2.6.7 прошли `tests/e2e/saved-permissions.test.mjs` (согласие,
проект, связанное дерево, запрет, перезапуск, отзыв) и
`tests/e2e/permission-questions.test.mjs` (вызов `git status`, вопрос
поверх разрешения сессии, повтор после `always`, отзыв). Второй тест при
совместном запуске с временным каталогом внутри `node_modules` превысил
тайм-аут клиента; отдельно с `TMPDIR=/tmp` прошёл. Причина тайм-аута
не установлена. Эти проверки охватывают существующий механизм, без
воспроизведения всех сценариев публикации и MCP из аудита.
