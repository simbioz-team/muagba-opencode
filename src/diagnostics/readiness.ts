import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { checksConfigurationDefinitions } from '../checks/setup.ts'
import { generalConfiguration } from '../configuration/general.ts'
import { readProjectConfiguration } from '../configuration/index.ts'
import { orchestrationDefinitions } from '../orchestration/configuration.ts'
import { pipelinePlan } from './pipeline.ts'
import pkg from '../../package.json' with {type:'json'}

// Values and precedence belong to the readers. Never echo commands, environment,
// connection settings, permissions, model credentials or parser exceptions.
export type Finding = {
  operation: string; source: string; required: boolean;
  state: 'ok'|'defect'|'unavailable'|'denied'|'not_applicable'; detail: string
}
export function inventory(root:string, main=root) {
  const rows:string[]=[]
  const owner=(()=>{try{return pipelinePlan(root,main).owner}catch{return main}})()
  for(const def of [generalConfiguration,...checksConfigurationDefinitions(),...orchestrationDefinitions()]) {
    const base=def.path.startsWith('orchestration/')?owner:root
    const file='.muagba/'+def.path
    try {
      const layer=readProjectConfiguration(base,def.path,pkg.version,[def.schemaVersion],def.schema)
      if(!layer){rows.push(`${file}: нет зарегистрированного профиля`); continue}
      const keys=Object.entries(layer.sources)
      if(!keys.length)rows.push(`${file}: нет явных значений`)
      for(const [key,path] of keys){
        const parts=key.split('/').slice(1).map(s=>s.replaceAll('~1','/').replaceAll('~0','~'))
        const value=parts.reduce<unknown>((x,k)=>x && typeof x==='object'?Reflect.get(x,k):undefined,layer.value)
        const show=typeof value==='boolean'||typeof value==='number'||['severity','scope','group','detail','permissions','orchestration','checks','kind','normalRole'].includes(parts.at(-1)!) && typeof value==='string'
        const label=key.includes('/inputs/')?key.split('/inputs/')[0]+'/inputs':key
        rows.push(`${def.path} ${label} = ${show?String(value):Array.isArray(value)?`элементов: ${value.length}`:'задано'} ← ${relative(base,path)}`)
      }
    } catch {rows.push(`${file}: проверьте схему, версию и манифест`)}
  }
  for(const [dir,files] of [[root,['opencode.jsonc','opencode.json','AGENTS.md','.opencode/invariants.md','.opencode/setup.json','.opencode/branch-rules.json','.opencode/protected-paths.txt','.opencode/check.sh','.opencode/worktree-setup','.worktreeinclude','.github/workflows/ci.yml','.github/workflows/version.yml','.opencode/night/settings.json','.opencode/night/approved.json','.opencode/doc-config.json','.opencode/response-codes.json','.opencode/heavy-commands','.opencode/routing.json','.muagba/manifest.json','.gitignore','docs/constitution.md','docs/workflow.md','docs/definition-of-done.md','docs/tech-stack.md','docs/structure.md']], [main,['.muagba/local/usage.yaml','.muagba/local/permissions.yaml','.opencode/permissions.json','.opencode/protected_path.json',...['base','day','night','audit'].map(k=>`.muagba/permissions/${k}.yaml`)]]] as const){
    for (const f of files)rows.push(`${f}: ${existsSync(join(dir,f))?'есть':'нет'}${dir===root?'':' (основное дерево)'}`)
  }
  for(const group of ['roles','mcp','plugins']){
    const path=`.muagba/permissions/${group}`
    try {const dir=join(main,path);const n=lstatSync(dir).isDirectory()?readdirSync(dir).filter(x=>x.endsWith('.yaml')).length:0;rows.push(`${path}: профилей ${n}`)}catch{rows.push(`${path}: нет данных`)}
  }
  try {const {settings,routing}=pipelinePlan(root,main);rows.push(`Маршрут: ${routing?.source??'не задан'}; лимиты из профиля: ${JSON.stringify(settings?.parallelism??{})}`)}catch{rows.push('Проверьте настройки оркестрации')}
  return ['Настройки · наличие файла не подтверждает работоспособность',...new Set(rows)].join('\n').replace(/[\p{Cf}`]/gu,' ')
}

import { localPipeline, profile } from './pipeline.ts'
import { mechanisms } from '../configuration/general.ts'
import { route, kinds, type CatalogModel } from '../routing.ts'

export function assess(facts:Finding[]) {
  const active=facts.filter(f=>f.state!=='not_applicable')
  if(active.some(f=>f.required && f.state==='defect'))return 'Заблокировано'
  if(!active.length || active.some(f=>f.required && f.state!=='ok'))return 'Недостаточно данных'
  return active.some(f=>f.state!=='ok')?'Есть рекомендации':'Условия выполнены'
}
export function readiness(root:string,main=root,models?:CatalogModel[]) {
  const facts:Finding[]=[]
  const add=(operation:string,source:string,state:Finding['state'],detail:string,required=true)=>facts.push({operation,source,state,detail,required})
  const local='Обычная работа'
  add(local,'MUAGBA','ok','Можно обсуждать проект и готовить документы.')
  const roles='Назначение исполнителей'
  try {
    const {settings,routing}=pipelinePlan(root,main)
    if(!routing) add(roles,'routing.yaml / routing.json','defect','Выберите профиль моделей для управляемого запуска.',settings?.managed===true||mechanisms(main)?.orchestration==='managed')
    else if(!models) add(roles,routing.source,'unavailable','Сверьте доступность моделей в OpenCode.')
    else for(const kind of kinds){
      try {route(routing.policy,models,{kind,risk:[]},false,undefined,settings?.roles);add(roles,routing.source,'ok',`${kind}: маршрут рассчитан`)}
      catch {add(roles,routing.source,'defect',`${kind}: проверьте модель и резерв в активном профиле.`)}
    }
  }catch{add(roles,'.muagba/orchestration','defect','Проверьте совместимость версий, манифест и профиль моделей.')}
  const checks='Подтверждение качества'
  const {report}=localPipeline(root,main)
  for(const problem of report.issues)add(checks,'checks','defect',problem)
  for(const note of report.notes)if(!note.startsWith('Роли недоступны'))add(checks,'План проверок','unavailable',note,false)
  try {
    const data=profile(root,report)
    if(!data)add(checks,'check.sh','unavailable','Сверьте пользовательский скрипт вручную.')
    else if(!Object.keys(data.checks).length)add(checks,'checks.yaml','defect','Назначьте проверки: пустой набор не доказывает готовность.')
    else {
      for(const [name,rule] of Object.entries(data.readiness)){
        const ids=data.groups[rule.group]
        if(!Array.isArray(ids)||!ids.some(id=>data.checks[id]?.severity==='blocking'))add(checks,'readiness.yaml','defect',`${name}: в группе ${rule.group} нет обязательных проверок.`)
      }
      add(checks,'Отчёт запуска','unavailable','План не доказывает прохождение проверок. Сверьте результат на текущей ревизии.')
    }
  }catch{add(checks,'.muagba/manifest.json',existsSync(join(root,'.muagba/manifest.json'))?'defect':'unavailable','Проверьте версию и установку профиля проверок.')}
  return facts
}

export function renderFindings(facts:Finding[]){
  const lines=['Готовность проекта · оценка условий']
  for(const op of new Set(facts.map(f=>f.operation))){
    const group=facts.filter(f=>f.operation===op)
    lines.push('',`${op}: ${assess(group)}`)
    for(const f of group)lines.push(`• ${f.required?'Обязательно':'Желательно'} · ${f.source}: ${f.detail}`)
  }
  return lines.map(l=>l.replace(/[\p{Cc}\p{Cf}`]/gu,' ')).join('\n')
}
