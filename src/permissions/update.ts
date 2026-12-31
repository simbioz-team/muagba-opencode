import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { guardsOff, PLUGIN_ROOT } from "../config.ts"
import { parseConfiguration, validateConfiguration, planConfigurationUpdate, writeOverrideValue, type ConfigurationProposal } from "../configuration/index.ts"
import { readGeneralConfiguration } from "../configuration/general.ts"
import { installedPolicyDir, connectionPolicyDir, legacyMcpPolicyDir, profileFallback, type ProfileMode } from "./connection-rules.ts"
import { loadLayers } from "./layers.ts"
import layerSchema from "./layers.schema.json" with { type: "json" }
import connectionSchema from "./connection-rules.schema.json" with { type: "json" }
import { installedRules, jsonRows, legacyMcpRemovals } from "./update-jsonc.ts"
import { yamlRows, entries } from "./update-yaml.ts"
import { available, changed, formatRows, row, safePlanLine, SelectionError, subjectKey, previewRemovals, type Row, type History, type Part } from "./update-rows.ts"
import profileSchema from "./launch-profile.schema.json" with { type: "json" }
import { fallback as projectFallback } from "./project-defaults.ts"
import { permissionsFile } from "../project-permissions.ts"
import { projectRemovals } from "./update-project.ts"
import { permissionDocument, readPermissionRules, resetPermissionArrays } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"
import { changeWrites, commitChanges, isLegacyMcpPolicy, isPermissionLayer, readSafe, readSafeImage, type Change } from "../configuration/update-store.ts"
import type { FramePlan } from "../updates/frame.ts"
import { checkOrchestration } from "../orchestration/configuration.ts"

export type Inventory = {kind:string; name:string; identity?:string; fallback?:string; canAllow?:boolean; projectMode?:ProfileMode}[]
export type Supply = {
  version:string; template:string; layers:Map<string,string>; fallbacks:Map<string,string>; modes:Map<string,ProfileMode>;
  configuration?: ConfigurationProposal | null
  frame?: FramePlan
  remove?: Record<string,string>[]
}
type Revision = {version:string; fingerprint:string; files:Record<string,string>; rules:Rule[]; preserved?:Record<string,string>}
type State = {
  revision?:Revision
  auto:boolean
  paused?:string
  history?:History
  declined?:Record<string,string>
  undo?:{revision?:Revision; changes:Change[]; diff:string[]; rules:Rule[]; auto?:boolean; history?:History; declined?:Record<string,string>}
  restoredRules?:Rule[]
}
const hash = (value:string) => createHash("sha256").update(value).digest("hex")
const config = "opencode.jsonc"
const stateKey = "@state"
const generalConfig = ".muagba/config.yaml"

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
  const roleDir=join(plugin,directory,"roles")
  if (lstatSync(roleDir,{throwIfNoEntry:false})) {
    for (const file of readdirSync(roleDir).sort()) {
      if (!/^[\w-]+\.yaml$/.test(file)) continue
      const key=`roles/${file.slice(0,-5)}`
      layers.set(key,source(key,"layer"))
    }
  }
  for (const {kind,name,fallback,projectMode} of inventory) {
    if (!/^[\w-][\w.-]*$/.test(name)) continue
    const key = `${kind === "mcp" ? "mcp" : "plugins"}/${name}`
    if (fallback) fallbacks.set(key,fallback)
    if (projectMode) modes.set(key,projectMode)
    // Connection status affects runtime access and confirmation, never the supplied file.
    layers.set(key,`${source(key,kind === "mcp" ? "mcp" : "connection").trimEnd()}\n`)
  }
  const file=`${directory}/update.yaml`
  const directives=lstatSync(join(plugin,file),{throwIfNoEntry:false}) ? parseConfiguration(read(file),file) : {remove:[]}
  if (Object.keys(directives).some(k=>k!=="remove")) throw new Error(`${file}: неизвестная директива`)
  return {version,template,layers,fallbacks,modes,remove:directives.remove as Record<string,string>[]}
}

function removals(supply:Supply) {
  const remove=supply.remove ?? []
  validateConfiguration({version:1,deny:remove},layerSchema,"defaults/update.yaml: remove")
  return new Set(remove.map(entry=>{
    if ("effect" in entry) throw new Error("remove: укажите только действие и шаблон")
    return JSON.stringify(Object.entries(entry)[0])
  }))
}

// Include project and personal overrides in the approval, never in the report.
function context(root:string,paths=new Set<string>()) {
  const digest = createHash("sha256")
  digest.update(guardsOff(root)?"off":"on")
  function visit(path:string) {
    const file = join(root,path)
    const info = lstatSync(file,{throwIfNoEntry:false})
    if (!info) return
    if (realpathSync(file) !== file) throw new Error("Ссылка в настройках")
    if (info.isDirectory()) {
      for (const name of readdirSync(file).sort()) visit(`${path}/${name}`)
    } else if (info.isFile()) {
      paths.add(path)
      digest.update(JSON.stringify([path,info.mode,hash(readFileSync(file,"utf8"))]))
    }
    else throw new Error("Необычный файл настроек")
  }
  for (const path of [connectionPolicyDir,installedPolicyDir,legacyMcpPolicyDir,".muagba/local/permissions.yaml",permissionsFile]) visit(path)
  return digest.digest("hex")
}

function layer(text:string, path:string) {
  const value = parseConfiguration(text,path)
  const connection = /\/(mcp|plugins)\//.test(path)
  validateConfiguration(value,connection ? connectionSchema : /\/(day|night)\.yaml$/.test(path) && "rules" in value ? profileSchema : layerSchema,path)
  if (connection && path.startsWith(installedPolicyDir) && (value.allow ||
      (Array.isArray(value.rules) && value.rules.some(rule =>
        typeof rule === "object" && rule && "effect" in rule && rule.effect === "allow"))))
    throw new Error("Доверие требует проектного правила")
  return value
}

// A reset is never inferred from an upgrade, even on first installation.
export function resetPlan(root:string,supply:Supply,linked=false) {
  if (guardsOff(root)) throw new SelectionError("Восстановление разрешений доступно после guards on.")
  const raw=readSafe(root,stateKey)
  const saved:State=raw===null?{auto:false}:JSON.parse(raw)
  const paths=new Set<string>()
  const evidence=context(root,paths)
  const changes:Change[]=[]
  function stage(path:string,after:string|null) {
    const {text:before,mode:expectedMode}=readSafeImage(root,path)
    if (before!==after) changes.push({path,before,after,expectedMode,
      targetMode:before===null && after!==null?0o600:undefined})
  }
  const text=readSafe(root,config)
  if (text===null) throw Error("Нет opencode.jsonc")
  const updated=resetPermissionArrays(text,supply.template)
  const array=permissionDocument(updated).array!
  const revision:Revision={version:supply.version,files:{},rules:readPermissionRules(updated)!,
    fingerprint:hash(updated.slice(array.start,array.end))}
  stage(config,updated)
  if (!linked) {
    checkOrchestration(root)
    const general=readGeneralConfiguration(root)
    if (general && (general.value.mechanisms as {permissions?:string}|undefined)?.permissions!=="layered")
      stage(generalConfig,writeOverrideValue(readSafe(root,generalConfig)??"",["mechanisms","permissions"],"layered",generalConfig))
    for (const [key,body] of supply.layers) {
      if (/^(mcp|plugins)\//.test(key)) continue
      const path=`${installedPolicyDir}/${key}.yaml`
      layer(body,path)
      stage(path,body)
      revision.files[key]=hash(body)
    }
    for (const path of paths) {
      if (!isPermissionLayer(path) || /\/(mcp|plugins)\//.test(path) || path===`${connectionPolicyDir}/base.yaml`) continue
      if (!path.startsWith(installedPolicyDir+"/") || !supply.layers.has(path.slice(installedPolicyDir.length+1,-5)))
        stage(path,null)
    }
    stage(`${connectionPolicyDir}/base.yaml`,readFileSync(new URL("./defaults/layer.yaml",import.meta.url),"utf8"))
    stage(permissionsFile,null)
  }
  const id=hash(JSON.stringify([root,raw,evidence,text,revision,changes,linked]))
  const report=changes.map(c=>`${c.after===null?"Удалить":"Восстановить"}: ${c.path}`)
  return {id,report,apply(){
    if (resetPlan(root,supply,linked).id!==id) throw Error("План изменён")
    if (!changes.length) return
    const next:State={revision,auto:saved.auto,undo:{revision:saved.revision,changes,diff:report,
      rules:activeTemplate(root,supply.template),auto:saved.auto,history:saved.history,declined:saved.declined}}
    commitChanges(root,[...changes,{path:stateKey,before:raw,after:JSON.stringify(next)}])
  }}
}

export function updatePlan(root:string,supply:Supply,rollback=false) {
  const raw = readSafe(root,stateKey)
  const saved:State = raw === null ? {auto:false} : JSON.parse(raw)
  const previous = saved.revision
  const changes:Change[] = []
  const diff:string[] = []
  const proposal = supply.configuration
  const remove=removals(supply)
  const paths=new Set<string>()
  const evidence=context(root,paths)
  const delivery = hash(JSON.stringify([supply.version,supply.template,[...supply.layers].sort(),[...remove].sort(),supply.frame?.delivery]))
  let compatible = true
  let next:State
  const conflicts:string[] = []
  const rows:Row[] = []
  const parts = new Map<string,Part>()
  const fileDetails = new Map<string,string[]>()
  const groupFor = new Map<string,{rows:Row[]; compatible:boolean}>()
  const signature=(r:Row)=>hash(JSON.stringify([r.after,groupFor.has(r.path)?delivery:undefined]))
  const decisionKey=(r:Row)=>r.removalGroup?hash(r.removalGroup):r.key
  const declined=(r:Row)=>saved.declined?.[decisionKey(r)]===signature(r)
  const managedGroups: {rows:Row[]; compatible:boolean}[] = []
  let json:ReturnType<typeof jsonRows>|undefined
  function block(path:string,reason:string,proposed:Row[]=[]) {
    conflicts.push(`${path}: ${reason}`)
    if (!proposed.length) proposed.push(row(path,"Проверка источника","?","?"))
    rows.push(...proposed.map(item=>({...item,before:"?",blocked:reason})))
    compatible=false
  }
  const configImage = readSafeImage(root,config)
  const before = configImage.text
  const active = before !== null || previous !== undefined
  if (!active) conflicts.push("Нет opencode.jsonc — управление не включено")
  if (rollback) {
    if (!saved.undo) conflicts.push("Нет обновления для отката")
    else {
      for (const item of saved.undo.changes) {
        if (item.path===config && guardsOff(root)) conflicts.push(`${config}: откат доступен после guards on`)
        const current = readSafeImage(root,item.path)
        const expectedMode = item.after === null ? undefined : item.targetMode ?? item.expectedMode
        if (current.text !== item.after || (expectedMode !== undefined && current.mode !== expectedMode))
          conflicts.push(`${item.path}: изменилось содержимое или режим доступа`)
        changes.push({
          path:item.path,before:item.after,after:item.before,
          expectedMode,
          targetMode:item.before === null ? undefined : item.expectedMode,
        })
      }
      if (saved.undo.changes.some(item=>item.path === ".opencode/muagba-sync.json")) {
        for (const item of supply.frame?.conflicts ?? [])
          if (item.path === ".opencode/muagba-sync.json") conflicts.push(item.reason)
      }
      diff.push(...saved.undo.diff.map(line=>`Отменить: ${line}`))
    }
    compatible = false
    next = {revision:saved.undo?.revision,auto:saved.undo?.auto ?? saved.auto,paused:delivery,
      restoredRules:saved.undo?.rules,history:saved.undo?.history,declined:saved.undo?.declined}
  } else {
    const revision:Revision = {version:supply.version,fingerprint:previous?.fingerprint ?? "",
      files:{...previous?.files},preserved:{...previous?.preserved},rules:activeTemplate(root,supply.template)}
    try {
      if (before === null) throw new Error()
      const trusted = loadLayers(root,"day")?.trusted === true
      if (guardsOff(root)) {
        const baseline = previous?.fingerprint || undefined
        // Verify inherited rules with the switcher; never write the enabled view.
        const enabled = execFileSync("python3",["-B",join(PLUGIN_ROOT,"scripts/guards_switch.py"),"verify-off","--cwd",root],
          {input:before,encoding:"utf8",stdio:["pipe","pipe","pipe"],timeout:10000})
        const view = jsonRows(enabled,supply.template,baseline,previous?.rules,remove,trusted)
        // An empty project may have declined every proposed permission.
        // Only an existing managed array needs proof of its disabled rules.
        if (!view.initial) {
          if (!before.includes("// MUAGBA-OFF ")) throw new Error()
          installedRules(enabled,supply.template,baseline)
        }
        if (view.rows.some(r=>changed(r) && !declined(r)))
          block(config,"обновление правил отложено до включения ограничений (guards on)")
      } else {
        json = jsonRows(before,supply.template,previous?.fingerprint || undefined,previous?.rules,remove,trusted)
        const after = json.render(()=>true)
        parts.set(config,json)
        rows.push(...json.rows)
        if (json.edited && json.rows.some(changed)) {
          const reason = json.initial ? "первое добавление permissions; выберите все строки «Границы» вместе" :
            json.rows.find(r=>r.conflict)?.conflict ?? "ручные правки"
          const grant = json.rows.some(r=>r.label==="База * *" && r.after==="allow" && changed(r))
          conflicts.push(`${config}: ${reason}${grant ? ". Внимание: общее разрешение * * → allow" : ""}`)
        }
        compatible = json.compatible
        changes.push({path:config,before,after,expectedMode:configImage.mode})
        diff.push(...json.diff)
        if (before !== after && !json.diff.length) diff.push(`${config}: оформление управляемых блоков`)
      }
    } catch {
      if (active) block(config,"не удалось подтвердить границы или происхождение правил; файл сохранён")
    }
    const installed=[...paths].filter(path=>path.startsWith(installedPolicyDir+"/") && isPermissionLayer(path))
      .map(path=>path.slice(installedPolicyDir.length+1,-5))
    const keys=new Set([...supply.layers.keys(),...Object.keys(previous?.files ?? {}),...remove.size?installed:[]])
    const priority=(key:string)=>!key.includes("/")?0:key.startsWith("roles/")?1:2
    for (const key of [...keys].sort().sort((a,b)=>priority(a)-priority(b))) {
      const path = `${installedPolicyDir}/${key}.yaml`
      const image = readSafeImage(root,path)
      const current = image.text
      const supplied = supply.layers.get(key) ?? null
      const desired = supplied && current && previous?.files[key]===hash(current) &&
        previous.preserved?.[key]===hash(supplied) ? current : supplied
      // Disconnected integrations retain their binding. Removing it could
      // silently grant the legacy fallback when a different server appears.
      if (desired === null && !remove.size) {
        if (current!==null) {
          try {
            const installed=layer(current,path)
            rows.push(...yamlRows(path,current,current,installed,installed).rows)
          } catch { block(path,"недопустимый формат сохранённого подключения") }
        }
        continue
      }
      const known = previous?.files[key]
      const edited = !known ? current!==null && current!==desired : (current===null || hash(current)!==known ||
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
      if (desired===null && !entries(old).some(x=>remove.has(subjectKey(x.rule)))) continue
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
      const part = yamlRows(path,current,desired,old,value,key.startsWith("mcp/") ?
        [fallback ?? "?",current===desired ? fallback ?? "?" : target] : undefined,edited,remove)
      if (edited && part.rows.some(changed)) {
        compatible=false
        conflicts.push(`${path}: ручные правки`)
        for (const r of part.rows) if (changed(r)) r.conflict="ручная правка управляемого слоя"
      }
      parts.set(path,part)
      rows.push(...part.rows)
      const after=part.render(()=>true)
      if (current!==after) diff.push(`${path}: ${old ? JSON.stringify(old) : "∅"} → ${after ? JSON.stringify(layer(after,path)) : "∅"}. ${effect}`)
      changes.push({path,before:current,after,
        expectedMode:current === null ? undefined : image.mode})
    }
    if (remove.size) for (const path of paths) {
      if (path===permissionsFile || isLegacyMcpPolicy(path)) {
        const image=readSafeImage(root,path)
        const part=path===permissionsFile?projectRemovals(image.text!,remove):legacyMcpRemovals(path,image.text!,remove)
        if (!part.rows.length) continue
        parts.set(path,part)
        rows.push(...part.rows)
        changes.push({path,before:image.text,after:part.render(()=>true),expectedMode:image.mode})
        compatible=false
        continue
      }
      if (!isPermissionLayer(path) || path.startsWith(installedPolicyDir+"/")) continue
      const image=readSafeImage(root,path)
      if (!image.text) continue
      const old=layer(image.text,path)
      if (!entries(old).some(x=>remove.has(subjectKey(x.rule)))) continue
      const part=yamlRows(path,image.text,image.text,old,old,undefined,true,remove)
      for (const r of part.rows) if (changed(r)) r.conflict="удаление пользовательского правила"
      parts.set(path,part)
      rows.push(...part.rows.filter(changed))
      changes.push({path,before:image.text,after:part.render(()=>true),expectedMode:image.mode})
      compatible=false
    }
    const managed = new Map<string,Change>()
    if (active && supply.frame) {
      for (const item of supply.frame.conflicts) block(item.path,item.reason)
      for (const change of supply.frame.changes) managed.set(change.path,change)
      for (const [path,lines] of Object.entries(supply.frame.details ?? {})) fileDetails.set(path,lines)
    }
    let configuration: ReturnType<typeof planConfigurationUpdate> | undefined
    if (active && proposal !== undefined) {
      try {
        if (!proposal) throw new Error("Список файлов конфигурации недоступен")
        const project = planConfigurationUpdate(root,supply.version,proposal)
        for (const item of proposal.missing ?? [])
          if (previous?.version !== supply.version || project.changes.some(changeWrites) || item.path.startsWith(".muagba/orchestration/"))
            block(item.path,item.reason)
        if (project.changes.some(changeWrites)) {
          for (const change of project.changes) {
            const existing = managed.get(change.path)
            if (existing && (existing.before !== change.before || existing.after !== change.after ||
                existing.targetMode !== change.targetMode)) throw new Error(`${change.path}: планы подсистем расходятся`)
          }
          configuration = project
          for (const [path,lines] of project.details)
            fileDetails.set(path,[...fileDetails.get(path) ?? [],...lines])
        }
      } catch (error) {
        block(".muagba/manifest.json",error instanceof Error ? error.message : "не удалось сверить конфигурацию проекта")
      }
    }
    function addGroup(files:Change[],label:string,safe:boolean) {
      if (!files.length) return
      compatible &&= safe
      const group = {rows:[] as Row[],compatible:safe}
      managedGroups.push(group)
      for (const change of files) {
        changes.push(change)
        groupFor.set(change.path,group)
        if (!changeWrites(change)) continue
        let before = change.before === null ? "—" : "текущая версия"
        let after = change.after === null ? "—" : "новая версия"
        if (change.path === generalConfig && proposal?.mechanisms && Object.keys(proposal.mechanisms).length) {
          before = change.before === null ? "—" : "прежняя активация"
          after = Object.entries(proposal.mechanisms).map(entry=>entry.join(": ")).join(", ")
        }
        const entry = row(change.path,label,before,after)
        entry.reason = `связано с обновлением файлов группы «${label}»`
        group.rows.push(entry)
        rows.push(entry)
      }
    }
    if (configuration?.changes.some(c=>managed.has(c.path))) {
      for (const change of configuration.changes)
        if (!managed.has(change.path)) managed.set(change.path,change)
      addGroup([...managed.values()],"Конфигурация и каркас MUAGBA",false)
    } else {
      addGroup(configuration?.changes ?? [],"Конфигурация MUAGBA",configuration?.compatible ?? false)
      addGroup([...managed.values()],"Каркас MUAGBA",false)
    }
    next = {revision,auto:saved.auto,undo:saved.undo}
  }
  if (active) for (const mode of ["day","night"] as const) {
    try { loadLayers(root,mode) } catch (error) {
      if (!rows.some(r=>r.blocked && String(error).includes(r.path))) throw error
    }
  }
  function outcomes(selection:Row[],files:Change[]) {
    const preview=new Map(files.map(c=>[c.path,c.after]))
    const configText=preview.get(config) ?? before
    const removed=selection.filter(r=>r.subject && r.after==="—")
    if (!removed.length) return
    if (configText && removed.some(r=>r.path===config))
      previewRemovals(removed.filter(r=>r.path===config),readPermissionRules(configText) ?? [],projectFallback.unmatched)
    const modes=["day","night"] as const
    const layers=modes.map(mode=>loadLayers(root,mode,preview))
    for (const r of removed) {
      if (r.path===config || r.path===permissionsFile) continue
      if (isLegacyMcpPolicy(r.path)) {
        previewRemovals([r],readPermissionRules(preview.get(r.path)!) ?? [],projectFallback.unmatched)
        continue
      }
      const {action,resource}=r.subject!
      const role=r.path.match(/\/roles\/([^/]+)\.yaml$/)?.[1]
      const effects=layers.map(l=>l?.decide(action,resource,role).effect ?? projectFallback.unmatched)
      r.outcome=effects[0]===effects[1]?effects[0]:`${effects[0]} днём, ${effects[1]} ночью`
    }
  }
  for (const r of rows) {
    r.previous=saved.history?.[r.key]
    r.declined=declined(r)
    if (r.declined) r.previous="Отклонено"
  }
  const offered=(r:Row)=>available(r) && !r.declined
  const proposed=changes.map(change=>{
    const part=parts.get(change.path)
    if (!part?.rows.some(r=>r.declined)) return change
    return {...change,after:part.render(offered)}
  })
  outcomes(rows.filter(offered),proposed)
  let configured: ReturnType<typeof readGeneralConfiguration>["value"] | undefined
  let generalSource: ReturnType<typeof readSafeImage> | undefined
  if (active && !rollback && proposal !== undefined) {
    try {
      configured = readGeneralConfiguration(root)?.value
      generalSource = readSafeImage(root,generalConfig)
    } catch { /* The configuration proposal reports the conflicting input. */ }
  }
  const updateSettings = configured?.updates as {autoApplyCompatible?:boolean}|undefined
  const auto = updateSettings?.autoApplyCompatible ?? saved.auto
  const id = hash(JSON.stringify([root,raw,delivery,changes,conflicts,auto,generalSource,proposal?.routingEvidence,
    [...supply.fallbacks].sort(),[...supply.modes].sort(),evidence,rollback]))
  const count = proposed.filter(c=>changeWrites(c) && (!groupFor.has(c.path) || groupFor.get(c.path)!.rows.some(offered))).length
  const paused = !rollback && saved.paused === delivery
  const pending = rollback ? !!count : rows.some(r=>r.blocked || offered(r))
  function display(enable=auto) {
    if (enable===auto) return rows
    const toggle = row("MUAGBA","Автоприменение",auto?"вкл":"выкл",enable?"вкл":"выкл")
    toggle.previous=saved.history?.[toggle.key]
    return [...rows,toggle]
  }
  function details(selection=rows) {
    const chosen = new Set(selection.filter(available).map(row=>row.path))
    const files = changes.flatMap(change=>{
      if (!chosen.has(change.path)) return []
      const entries = [...fileDetails.get(change.path) ?? []]
      const {before,after,expectedMode,targetMode} = change
      if (before === null || after === null || targetMode !== undefined && targetMode !== expectedMode) {
        const from = expectedMode?.toString(8) ?? "—"
        const to = after === null ? "—" : (targetMode ?? expectedMode ?? 0o600).toString(8)
        entries.push(`Режим файла: ${from} → ${to}`)
      }
      return entries.length ? [`${change.path}:`,...entries] : []
    }).map(safePlanLine)
    return files.length ? ["Что изменится в файлах:",...files] : []
  }
  function commit(enable:boolean,selection:Set<Row>,automatic=false) {
    if (!active || rollback) throw new Error("План недоступен")
    if (context(root)!==evidence || readSafe(root,config)!==before) throw new Error("План изменён. Повторите проверку.")
    if (automatic && [...selection].some(r=>!groupFor.get(r.path)?.compatible || r.declined))
      throw new SelectionError("Разрешения требуют подтверждения владельца.")
    const history={...saved.history}
    const declinedRules={...saved.declined}
    const accepted=rows.filter(r=>available(r)&&selection.has(r))
    for (const r of rows) if (available(r) && (!automatic || selection.has(r))) {
      history[r.key]=selection.has(r) ? automatic?"Автоматически":"Принято" : "Отклонено"
      if (selection.has(r)) delete declinedRules[decisionKey(r)]
    }
    if (!automatic) for (const r of rows) if (available(r) && !selection.has(r))
      declinedRules[decisionKey(r)]=signature(r)
    const toggle=display(!auto).at(-1)!
    if (enable!==auto) {
      if ([...selection].some(r=>r.key===toggle.key)) history[toggle.key]="Принято"
      else { history[toggle.key]="Отклонено"; enable=auto }
    }
    const chosen = (r:Row)=>selection.has(r)
    const selectedGroups = new Set(managedGroups.filter(group=>group.rows.some(chosen)))
    if ([...selectedGroups].some(group=>!group.rows.every(chosen)))
      throw new SelectionError("Файлы проектной конфигурации, каркаса и их манифесты в одной группе нужно обновлять вместе.")
    const revision=structuredClone(next.revision!)
    const actual:Change[]=[]
    for (const item of changes) {
      const group = groupFor.get(item.path)
      if (group) {
        if (selectedGroups.has(group)) actual.push({...item})
        continue
      }
      const part=parts.get(item.path)!
      const after=part.render(chosen)
      if (after!==item.before) actual.push({...item,after,
        targetMode:item.before === null && after !== null ? 0o600 : undefined})
      if (item.path===config) {
        if (after!==null && (part.rows.some(chosen) || !json!.edited)) Object.assign(revision,json!.snapshot(after,chosen))
      } else if (isPermissionLayer(item.path)) {
        const key=item.path.slice(installedPolicyDir.length+1,-5)
        if (after!==null) {
          part.verify?.(layer(after,item.path),chosen)
          if (!item.path.startsWith(installedPolicyDir+"/")) continue
          if (after!==item.before || after===item.after) revision.files[key]=hash(after)
          if (after!==item.before) {
            delete revision.preserved![key]
            const supplied=supply.layers.get(key)
            if (supplied && after!==supplied)
              revision.preserved![key]=part.rows.filter(available).every(chosen)?hash(supplied):"partial"
          }
        } else if (after!==item.before) delete revision.files[key]
      }
    }
    if (enable!==auto) {
      const change = actual.find(item=>item.path===generalConfig)
      if (change?.after !== undefined && change.after !== null) {
        change.after = writeOverrideValue(change.after,["updates","autoApplyCompatible"],enable,generalConfig)
      } else if (configured && generalSource) {
        const {text,mode} = generalSource
        actual.push({path:generalConfig,before:text,expectedMode:text === null ? undefined : mode,
          after:writeOverrideValue(text ?? "",["updates","autoApplyCompatible"],enable,generalConfig)})
      }
    }
    outcomes(accepted,actual)
    const report = [...formatRows(enable!==auto?[...accepted,toggle]:accepted,display(enable).filter(r=>r.blocked || changed(r) && (!r.declined || chosen(r)))).slice(1),...details(accepted)]
    const writes = actual.filter(changeWrites)
    const modified=writes.length>0 || enable!==auto || accepted.some(r=>r.path===config)
    const declined=!automatic && rows.some(r=>available(r)&&!chosen(r))
    const result:State = modified || (!declined && !conflicts.length && selection.size>0) ? {...next,revision,auto:enable} : {...saved}
    result.history=history
    result.declined=declinedRules
    if (modified) result.undo={revision:previous,changes:actual,diff:report,rules:activeTemplate(root,supply.template),
      auto,history:saved.history,declined:saved.declined}
    const after=JSON.stringify(result)
    if (after!==raw || writes.length) commitChanges(root,[...actual,{path:stateKey,before:raw,after}])
    return {count:writes.length,report}
  }
  return {id,count,diff,details,conflicts,auto,paused,compatible,pending,active,display,commit,
    automaticRows:managedGroups.filter(group=>group.compatible && !group.rows.some(r=>r.declined ||
      r.path.startsWith(connectionPolicyDir+"/") || r.path===generalConfig && proposal?.mechanisms?.permissions)).flatMap(group=>group.rows),
    from:previous?.version,to:next.revision?.version,
    apply(enable=auto,automatic=false) {
      if (conflicts.length) throw new Error("Конфликт настроек")
      if (!rollback) return commit(enable,new Set(display(enable).filter(offered)),automatic)
      const after = JSON.stringify(next)
      if (after !== raw || count) commitChanges(root,[...changes,{path:stateKey,before:raw,after}])
      return {count,report:diff}
    }}
}
