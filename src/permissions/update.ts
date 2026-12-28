import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { parseConfiguration, validateConfiguration } from "../configuration/index.ts"
import { installedPolicyDir, connectionPolicyDir, profileFallback, type ProfileMode } from "./connection-rules.ts"
import { loadLayers } from "./layers.ts"
import layerSchema from "./layers.schema.json" with { type: "json" }
import connectionSchema from "./connection-rules.schema.json" with { type: "json" }
import { installedRules, jsonRows } from "./update-jsonc.ts"
import { yamlRows } from "./update-yaml.ts"
import { available, changed, formatRows, row, type Row, type History, type Part } from "./update-rows.ts"
import { readPermissionRules } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"
import { commitChanges, readSafe, type Change } from "./update-store.ts"

export type Inventory = {kind:string; name:string; identity?:string; fallback?:string; canAllow?:boolean; projectMode?:ProfileMode}[]
export type Supply = {version:string; template:string; layers:Map<string,string>; fallbacks:Map<string,string>; modes:Map<string,ProfileMode>}
type Revision = {version:string; fingerprint:string; files:Record<string,string>; rules:Rule[]; preserved?:Record<string,string>}
type State = {
  revision?:Revision
  auto:boolean
  paused?:string
  history?:History
  reviewed?:string
  undo?:{revision?:Revision; changes:Change[]; diff:string[]; rules:Rule[]; auto?:boolean; history?:History}
  restoredRules?:Rule[]
}
const hash = (value:string) => createHash("sha256").update(value).digest("hex")
const config = "opencode.jsonc"
const stateKey = "@state"

export function activeTemplate(root:string,template:string) {
  const fallback = readPermissionRules(template) ?? []
  try {
    const raw = readSafe(root,stateKey)
    const saved:State|undefined = raw ? JSON.parse(raw) : undefined
    if (saved?.revision) return saved.revision.rules
    if (saved?.restoredRules) return saved.restoredRules
    const text = readSafe(root,config)
    if (!text) return fallback
    return installedRules(text,template)
  } catch {
    // Unknown projects keep the existing mandatory guard.
    return fallback
  }
}

export function permissionSupply(plugin:string, inventory:Inventory):Supply {
  const read = (file:string) => readFileSync(join(plugin,file),"utf8")
  const {version} = JSON.parse(read("package.json"))
  const template = read("template/opencode.jsonc")
  const directory = "src/permissions/defaults"
  const layers = new Map<string,string>()
  const fallbacks = new Map<string,string>()
  const modes = new Map<string,ProfileMode>()
  function source(file:string, fallback:string) {
    const path = `${directory}/${file}.yaml`
    return read(lstatSync(join(plugin,path),{throwIfNoEntry:false}) ? path : `${directory}/${fallback}.yaml`)
  }
  for (const role of readdirSync(join(plugin,"agents")).sort()) {
    if (/^[\w-]+\.md$/.test(role)) {
      const key = `roles/${role.slice(0,-3)}`
      layers.set(key,source(key,"layer"))
    }
  }
  for (const key of ["base","day","night"]) layers.set(key,source(key,"layer"))
  for (const {kind,name,identity,fallback,canAllow,projectMode} of inventory) {
    if (!identity || !/^[\w-][\w.-]*$/.test(name)) continue
    const key = `${kind === "mcp" ? "mcp" : "plugins"}/${name}`
    if (fallback) fallbacks.set(key,fallback)
    if (projectMode) modes.set(key,projectMode)
    layers.set(key,`${source(key,kind === "mcp" && canAllow ? "mcp" : "connection").trimEnd()}\nidentity: ${identity}\n`)
  }
  return {version,template,layers,fallbacks,modes}
}

// Include project and personal overrides in the approval, never in the report.
function context(root:string) {
  const digest = createHash("sha256")
  function visit(path:string) {
    const file = join(root,path)
    const info = lstatSync(file,{throwIfNoEntry:false})
    if (!info) return
    if (realpathSync(file) !== file) throw new Error("Ссылка в настройках")
    if (info.isDirectory()) {
      for (const name of readdirSync(file).sort()) visit(`${path}/${name}`)
    } else if (info.isFile()) digest.update(JSON.stringify([path,hash(readFileSync(file,"utf8"))]))
    else throw new Error("Необычный файл настроек")
  }
  for (const path of [connectionPolicyDir,installedPolicyDir,".muagba/local/permissions.yaml",".opencode/permissions.json"]) visit(path)
  return digest.digest("hex")
}

function layer(text:string, path:string) {
  const value = parseConfiguration(text,path)
  const connection = /\/(mcp|plugins)\//.test(path)
  validateConfiguration(value,connection ? connectionSchema : layerSchema,path)
  if (connection && (!value.identity || value.allow ||
      (Array.isArray(value.rules) && value.rules.some(rule =>
        typeof rule === "object" && rule && "effect" in rule && rule.effect === "allow"))))
    throw new Error("Доверие требует проектного правила")
  return value
}

export function updatePlan(root:string,supply:Supply,rollback=false) {
  const raw = readSafe(root,stateKey)
  const saved:State = raw === null ? {auto:false} : JSON.parse(raw)
  const previous = saved.revision
  const changes:Change[] = []
  const diff:string[] = []
  const delivery = hash(JSON.stringify([supply.version,supply.template,[...supply.layers].sort()]))
  let compatible = true
  let next:State
  const conflicts:string[] = []
  const rows:Row[] = []
  const parts = new Map<string,Part>()
  let json:ReturnType<typeof jsonRows>|undefined
  function block(path:string,reason:string,proposed:Row[]=[]) {
    conflicts.push(`${path}: ${reason}`)
    if (!proposed.length) proposed.push(row(path,"Проверка источника","?","?"))
    rows.push(...proposed.map(item=>({...item,before:"?",blocked:reason})))
    compatible=false
  }
  const before = readSafe(root,config)
  const active = before !== null || previous !== undefined
  if (!active) conflicts.push("Нет opencode.jsonc — управление не включено")
  if (rollback) {
    if (!saved.undo) conflicts.push("Нет обновления для отката")
    else {
      for (const item of saved.undo.changes) {
        if (readSafe(root,item.path) !== item.after) conflicts.push(item.path)
        if (/\/(mcp|plugins)\//.test(item.path) && item.after !== null) {
          const current = supply.layers.get(item.path.slice(installedPolicyDir.length+1,-5))
          if (!current || layer(current,item.path).identity !== layer(item.after,item.path).identity)
            conflicts.push(`${item.path}: изменилось подключение`)
        }
        changes.push({path:item.path,before:item.after,after:item.before})
      }
      diff.push(...saved.undo.diff.map(line=>`Отменить: ${line}`))
    }
    compatible = false
    next = {revision:saved.undo?.revision,auto:saved.undo?.auto ?? saved.auto,paused:delivery,
      restoredRules:saved.undo?.rules,history:saved.undo?.history}
  } else {
    const revision:Revision = {version:supply.version,fingerprint:previous?.fingerprint ?? "",
      files:{...previous?.files},preserved:{...previous?.preserved},rules:activeTemplate(root,supply.template)}
    try {
      if (before === null) throw new Error()
      json = jsonRows(before,supply.template,previous?.fingerprint || undefined,previous?.rules)
      const after = json.render(()=>true)
      parts.set(config,json)
      rows.push(...json.rows)
      if (json.edited) {
        const reason = json.initial ? "первое добавление permissions; выберите все строки «Границы» вместе" :
          json.rows.find(r=>r.conflict)?.conflict ?? "ручные правки"
        const grant = json.rows.some(r=>r.label==="База * *" && r.after==="allow" && changed(r))
        conflicts.push(`${config}: ${reason}${grant ? ". Внимание: общее разрешение * * → allow" : ""}`)
      }
      compatible = json.compatible
      changes.push({path:config,before,after})
      diff.push(...json.diff)
      if (before !== after && !json.diff.length) diff.push(`${config}: оформление управляемых блоков`)
    } catch {
      if (active) block(config,"не удалось подтвердить границы или происхождение правил; файл сохранён")
    }
    for (const key of [...new Set([...supply.layers.keys(),...Object.keys(previous?.files ?? {})])].sort()) {
      const path = `${installedPolicyDir}/${key}.yaml`
      const current = readSafe(root,path)
      const supplied = supply.layers.get(key) ?? null
      const desired = supplied && current && previous?.files[key]===hash(current) &&
        previous.preserved?.[key]===hash(supplied) ? current : supplied
      // Disconnected integrations retain their binding. Removing it could
      // silently grant the legacy fallback when a different server appears.
      if (desired === null && /^(mcp|plugins)\//.test(key)) {
        revision.files[key] = previous!.files[key]
        if (current!==null) {
          try {
            const installed=layer(current,path)
            rows.push(...yamlRows(path,current,current,installed,installed).rows)
          } catch { block(path,"недопустимый формат сохранённого подключения") }
        }
        continue
      }
      const known = previous?.files[key]
      const edited = !!known && (current===null || hash(current)!==known ||
        (!!previous?.preserved?.[key] && current!==desired))
      let value, old
      try {
        value = desired === null ? null : layer(desired,path)
        old = current === null ? null : layer(current,path)
      } catch {
        block(path,"недопустимый формат слоя или доверие подключения",
          value?yamlRows(path,null,desired,null,value).rows:[])
        continue
      }
      if (!known && current !== null && current !== desired) {
        block(path,"неизвестное происхождение",yamlRows(path,null,desired,null,value).rows)
        continue
      }
      const inert = (v:typeof value) => !v || Object.entries(v).every(([k,x]) =>
        k === "version" || (Array.isArray(x) && !x.length))
      if (!(inert(old) && inert(value)) && JSON.stringify(old) !== JSON.stringify(value)) compatible = false
      const fallback = supply.fallbacks.get(key)
      const pinOnly = value && Object.keys(value).every(k=>k === "version" || k === "identity")
      const target = profileFallback(supply.modes.get(key) ?? "none",
        pinOnly ? "none" : value && (value.ask || value.deny) ? "grouped" : "fixed",
        fallback === "deny" ? "deny" : "ask")
      const effect = key.startsWith("mcp/") ?
        `Решение MCP по умолчанию: ${fallback ?? "неизвестно"} → ${target}; явные проектные правила сохраняются.` :
        key.startsWith("plugins/") ? "Плагин: без выдачи доверия; действуют только ограничения." :
        inert(old) && inert(value) ? "Решения без изменений." : "Слой до проектных переопределений (allow → ask → deny)."
      if (current!==desired) diff.push(`${path}: ${old ? JSON.stringify(old) : "∅"} → ${value ? JSON.stringify(value) : "∅"}. ${effect}`)
      if (value?.identity && ((old && old.identity!==value.identity) || (edited && !old))) {
        block(path,"изменилась или утрачена идентичность подключения",yamlRows(path,null,desired,null,value).rows)
        continue
      }
      const part = yamlRows(path,current,desired,old,value,key.startsWith("mcp/") ?
        [fallback ?? "?",current===desired ? fallback ?? "?" : target] : undefined,edited)
      if (edited) {
        compatible=false
        conflicts.push(`${path}: ручные правки`)
        for (const r of part.rows) if (changed(r)) r.conflict="ручная правка управляемого слоя"
      }
      parts.set(path,part)
      rows.push(...part.rows)
      changes.push({path,before:current,after:desired})
    }
    next = {revision,auto:saved.auto,undo:saved.undo}
  }
  if (active) for (const mode of ["day","night"] as const) {
    try { loadLayers(root,mode) } catch (error) {
      if (!rows.some(r=>r.blocked && String(error).includes(r.path))) throw error
    }
  }
  for (const r of rows) r.previous=saved.history?.[r.key]
  const id = hash(JSON.stringify([root,raw,delivery,changes,[...supply.fallbacks].sort(),[...supply.modes].sort(),context(root),rollback]))
  const count = changes.filter(c=>c.before !== c.after).length
  const paused = !rollback && (saved.paused === delivery || saved.reviewed === delivery)
  const pending = !!count || !!conflicts.length || rows.some(available)
  const auto = saved.auto
  function display(enable=auto) {
    if (enable===auto) return rows
    const toggle = row("MUAGBA","Автоприменение",auto?"вкл":"выкл",enable?"вкл":"выкл")
    toggle.previous=saved.history?.[toggle.key]
    return [...rows,toggle]
  }
  function commit(enable:boolean,selection:Set<Row>,automatic=false) {
    if (!active || rollback) throw new Error("План недоступен")
    const history={...saved.history}
    const accepted=rows.filter(r=>available(r)&&selection.has(r))
    for (const r of rows) if (available(r))
      history[r.key]=selection.has(r) ? automatic?"Автоматически":"Принято" : "Отклонено"
    const toggle=display(!auto).at(-1)!
    if (enable!==auto) {
      if ([...selection].some(r=>r.key===toggle.key)) history[toggle.key]="Принято"
      else { history[toggle.key]="Отклонено"; enable=auto }
    }
    const chosen = (r:Row)=>selection.has(r)
    const revision=structuredClone(next.revision!)
    const actual:Change[]=[]
    for (const item of changes) {
      const part=parts.get(item.path)!
      const after=part.render(chosen)
      if (after!==item.before) actual.push({...item,after})
      if (item.path===config) {
        if (after!==null && (part.rows.some(chosen) || !json!.edited)) Object.assign(revision,json!.snapshot(after,chosen))
      } else {
        const key=item.path.slice(installedPolicyDir.length+1,-5)
        if (after!==null) {
          part.verify?.(layer(after,item.path),chosen)
          if (after!==item.before || after===item.after) revision.files[key]=hash(after)
          if (after!==item.before) {
            delete revision.preserved![key]
            if (item.after && after!==item.after)
              revision.preserved![key]=part.rows.filter(available).every(chosen)?hash(item.after):"partial"
          }
        } else if (after!==item.before) delete revision.files[key]
      }
    }
    const report = formatRows(enable!==auto?[...accepted,toggle]:accepted,display(enable)).slice(1)
    const modified=actual.length>0 || enable!==auto || accepted.some(r=>r.path===config)
    const declined=rows.some(r=>available(r)&&!chosen(r))
    const result:State = modified || (!declined && !conflicts.length && selection.size>0) ? {...next,revision,auto:enable} : {...saved}
    result.history=history
    if (declined) result.reviewed=delivery
    if (modified) result.undo={revision:previous,changes:actual,diff:report,rules:activeTemplate(root,supply.template),
      auto,history:saved.history}
    const after=JSON.stringify(result)
    if (after!==raw || actual.length) commitChanges(root,[...actual,{path:stateKey,before:raw,after}])
    return {count:actual.length,report}
  }
  return {id,count,diff,conflicts,auto,paused,compatible,pending,active,display,commit,
    from:previous?.version,to:next.revision?.version,
    apply(enable=auto,automatic=false) {
      if (conflicts.length) throw new Error("Конфликт настроек")
      if (!rollback) return commit(enable,new Set(display(enable).filter(available)),automatic)
      const after = JSON.stringify(next)
      if (after !== raw || count) commitChanges(root,[...changes,{path:stateKey,before:raw,after}])
      return {count,report:diff}
    }}
}
