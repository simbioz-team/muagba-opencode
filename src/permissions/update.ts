import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { parseConfiguration, validateConfiguration } from "../configuration/index.ts"
import { installedPolicyDir, connectionPolicyDir, profileFallback, type ProfileMode } from "./connection-rules.ts"
import { loadLayers } from "./layers.ts"
import layerSchema from "./layers.schema.json" with { type: "json" }
import connectionSchema from "./connection-rules.schema.json" with { type: "json" }
import { installedRules, planJsonc } from "./update-jsonc.ts"
import { readPermissionRules } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"
import { commitChanges, readSafe, type Change } from "./update-store.ts"

export type Inventory = {kind:string; name:string; identity?:string; fallback?:string; canAllow?:boolean; projectMode?:ProfileMode}[]
export type Supply = {version:string; template:string; layers:Map<string,string>; fallbacks:Map<string,string>; modes:Map<string,ProfileMode>}
type Revision = {version:string; fingerprint:string; files:Record<string,string>; rules:Rule[]}
type State = {
  revision?:Revision
  auto:boolean
  paused?:string
  undo?:{revision?:Revision; changes:Change[]; diff:string[]; rules:Rule[]}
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
    next = {revision:saved.undo?.revision,auto:saved.auto,paused:delivery,restoredRules:saved.undo?.rules}
  } else {
    const revision:Revision = {version:supply.version,fingerprint:"",files:{},rules:readPermissionRules(supply.template) ?? []}
    try {
      if (before === null) throw new Error()
      const json = planJsonc(before,supply.template,previous?.fingerprint)
      revision.fingerprint = json.fingerprint
      compatible = json.compatible
      changes.push({path:config,before,after:json.text})
      diff.push(...json.diff)
      if (before !== json.text && !json.diff.length) diff.push(`${config}: оформление управляемых блоков`)
    } catch { if (active) conflicts.push(`${config}: неизвестное происхождение или ручные правки`) }
    for (const key of [...new Set([...supply.layers.keys(),...Object.keys(previous?.files ?? {})])].sort()) {
      const path = `${installedPolicyDir}/${key}.yaml`
      const current = readSafe(root,path)
      const desired = supply.layers.get(key) ?? null
      // Disconnected integrations retain their binding. Removing it could
      // silently grant the legacy fallback when a different server appears.
      if (desired === null && /^(mcp|plugins)\//.test(key)) {
        revision.files[key] = previous!.files[key]
        continue
      }
      const known = previous?.files[key]
      if (known ? current === null || hash(current) !== known : current !== null && current !== desired) {
        conflicts.push(path)
        continue
      }
      if (desired !== null) revision.files[key] = hash(desired)
      changes.push({path,before:current,after:desired})
      const value = desired === null ? null : layer(desired,path)
      if (current === desired) continue
      const old = current === null ? null : layer(current,path)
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
      diff.push(`${path}: ${old ? JSON.stringify(old) : "∅"} → ${value ? JSON.stringify(value) : "∅"}. ${effect}`)
    }
    const modified = changes.filter(c=>c.before !== c.after)
    next = {revision,auto:saved.auto,undo:modified.length ?
      {revision:previous,changes:modified,diff,rules:activeTemplate(root,supply.template)} : saved.undo}
  }
  if (active) for (const mode of ["day","night"] as const) loadLayers(root,mode)
  const id = hash(JSON.stringify([root,raw,delivery,changes,[...supply.fallbacks].sort(),[...supply.modes].sort(),context(root),rollback]))
  const count = changes.filter(c=>c.before !== c.after).length
  const paused = !rollback && saved.paused === delivery
  const pending = !!count || !previous || previous.version !== supply.version || !!conflicts.length
  const auto = saved.auto
  return {id,count,diff,conflicts,auto,paused,compatible,pending,active,
    from:previous?.version,to:next.revision?.version,
    apply(enable=auto) {
      if (conflicts.length) throw new Error("Конфликт настроек")
      const after = JSON.stringify({...next,auto:enable})
      if (after !== raw || count) commitChanges(root,[...changes,{path:stateKey,before:raw,after}])
    }}
}
