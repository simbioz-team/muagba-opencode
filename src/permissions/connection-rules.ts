import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { readConfiguration } from "../configuration/index.ts"
import { ruleMatches } from "../night.ts"
import { readPermissionRules } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"
import schema from "./connection-rules.schema.json" with { type: "json" }
import defaultsSchema from "./defaults/connections.schema.json" with { type: "json" }

export type McpDefinition = {
  type: string
  disabled?: boolean
  command?: readonly string[]
  cwd?: string
  environment?: Record<string, string>
  url?: string
  identity?: string
  headers?: Record<string, string>
  oauth?: unknown
  protocol?: unknown
}
export type McpInventory = {name: string; status: {status?: string; type?: string}}
export type PluginInventory = {
  id?: string
  state?: {status: string}
  source: {type: string; path?: string; target?: string; version?: string}
}

type Effect = Rule["effect"]
export type ConnectionDecision = {
  identity?: string
  effect: Effect
  source: string
  authoritative?: boolean
  // Only ordinary matches participate in file ordering. Server availability,
  // missing trust, mandatory confirmations and legacy restrictions do not.
  layer?: "defaults" | "connection" | "fallback"
  boundary?: {effect: Effect; source: string}
}
const rank = { allow: 0, ask: 1, deny: 2 }
const groupOrder = (Object.keys(rank) as Effect[]).sort((a, b) => rank[a] - rank[b])
const defaults = readConfiguration(join(import.meta.dirname, "defaults/connections.yaml"), defaultsSchema)
export const trustedFallback = defaults.trustedFallback as Effect
const groupedFallback = defaults.groupedFallback as "ask" | "deny"
export const unverifiedMcp = defaults.unverifiedMcp as "ask" | "deny"
export function mcpRestriction(_name:string, connected:boolean) {
  if (!connected) return unverifiedMcp
}
export type ProfileMode = "fixed" | "grouped" | "none"
export function profileFallback(project:ProfileMode, installed:ProfileMode, fixed:Effect) {
  if (project === "fixed") return fixed
  if (installed === "fixed") return "ask"
  return project === "grouped" || installed === "grouped" ? groupedFallback : trustedFallback
}
export const connectionPolicyDir = ".muagba/permissions"
export const installedPolicyDir = ".muagba/defaults/permissions"
export const legacyMcpPolicyDir = ".opencode/mcp-permissions"
const namespace = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_") + "_"
function entries(directory: string) {
  if (!lstatSync(directory, {throwIfNoEntry:false})) return []
  if (realpathSync(directory) !== directory) throw new Error(`${directory}: ожидается каталог правил проекта`)
  return readdirSync(directory).flatMap(name => {
    if (!name.endsWith(".yaml")) return []
    try { return [decodeURIComponent(name.slice(0, -5))] } catch { return [] }
  })
}

function ruleFile(root: string, kind: "mcp" | "plugins", name: string) {
  return join(root, connectionPolicyDir, kind, `${encodeURIComponent(name)}.yaml`)
}

// Installed profiles can require confirmation, but cannot confer trust.
// Only an explicitly bound project profile may grant access.
function installedMcpRules(root: string, name: string) {
  const file = join(root, installedPolicyDir, "mcp", `${encodeURIComponent(name)}.yaml`)
  const saved = loadRules(file)
  if (!saved) return
  // Legacy generated empty profiles (including rules: []) imposed ask on narta.
  if (!saved.rules.length) return
  const mode:ProfileMode = saved.pinOnly === false ? "grouped" : "fixed"
  return {file, mode, rules: saved.rules?.filter(rule => rule.effect !== "allow") ?? []}
}

function loadRules(file: string) {
  const stat = lstatSync(file, {throwIfNoEntry:false})
  if (!stat) return
  if (!stat.isFile() || realpathSync(file) !== file) throw new Error(`${file}: ожидается обычный файл правил`)
  const values = readConfiguration(file, schema)
  const rules = values.rules !== undefined ? values.rules as Rule[] : groupOrder.flatMap(effect => {
    const group = (values[effect] ?? []) as {tool: string}[]
    return group.map(({tool}) => ({action: tool, resource: "*", effect}))
  })
  return {rules, pinOnly: values.rules === undefined ? groupOrder.every(group => values[group] === undefined) : undefined}
}

function pluginProfile(file:string, installed:boolean) {
  const saved = loadRules(file)
  if (!saved) return
  return {file, rules:installed ? saved.rules.filter(rule=>rule.effect !== "allow") : saved.rules}
}

function scopedRules(rules: Rule[], prefix: string, name: string) {
  return rules.map(rule => {
    if (rule.action === "*") return {...rule, action: `${prefix}*`}
    if (!rule.action.startsWith(prefix)) throw new Error(`правило вне набора инструментов MCP ${name}`)
    return rule
  })
}

function legacyDirectory(root: string) {
  const base = join(root, legacyMcpPolicyDir)
  const parent = lstatSync(base, {throwIfNoEntry:false})
  if (!parent) return
  if (!parent.isDirectory() || realpathSync(base) !== base)
    throw new Error(`${base}: ожидается каталог правил проекта`)
  return base
}

function readLegacyRules(root: string, prefix: string, name: string) {
  const base = legacyDirectory(root)
  if (!base) return
  const directory = join(base, prefix.slice(0, -1))
  const file = join(directory, "opencode.jsonc")
  const stat = lstatSync(directory, {throwIfNoEntry:false})
  if (!stat) return
  if (!stat.isDirectory() || realpathSync(directory) !== directory)
    throw new Error(`${directory}: ожидается каталог правил проекта`)
  const entry = lstatSync(file, {throwIfNoEntry:false})
  if (!entry?.isFile() || realpathSync(file) !== file) throw new Error(`${file}: недоступен файл старых правил`)
  const rules = readPermissionRules(readFileSync(file, "utf8"))
  if (!rules) throw new Error(`${file}: нет массива permissions`)
  return {file, rules: scopedRules(rules.filter(rule => rule.effect !== "allow"), prefix, name)}
}

export function matchingRule(rules: readonly Rule[], action: string, resources: readonly string[]) {
  const matched = (resources.length ? resources : ["*"]).map(resource => rules.findLast(rule =>
    ruleMatches(rule.action, action) && ruleMatches(rule.resource, resource)))
  const strongest = matched.reduce<Rule | undefined>((strictest, rule) => !strictest || (rule && rank[rule.effect] > rank[strictest.effect])
      ? rule : strictest, undefined)
  return strongest?.effect === "allow" && matched.includes(undefined) ? undefined : strongest
}

export function connectionPermissions(root: string, plugins: readonly PluginInventory[],
    servers: readonly McpInventory[], definitions: ReadonlyMap<string, McpDefinition>, policyRoot = root) {
  const status = new Map(servers.map(({name, status}) => [name, status.status ?? status.type]))
  const mcpNames = new Set([...status.keys(), ...definitions.keys(), ...entries(join(policyRoot, connectionPolicyDir, "mcp"))])
  const roots = [...new Set([policyRoot, root])]
  const namespaces = new Set([...mcpNames].map(namespace))
  for (const directory of roots.map(legacyDirectory)) {
    if (!directory) continue
    for (const name of readdirSync(directory)) {
      if (/^[A-Za-z0-9_-]+$/.test(name) && !namespaces.has(namespace(name))) mcpNames.add(name)
    }
  }
  const mcp = [...mcpNames].sort().map(name => {
    const definition = definitions.get(name)
    const identity = `mcp:${name}`
    const restriction = mcpRestriction(name, status.get(name) === "connected")
    const canAllow = !restriction
    const file = ruleFile(policyRoot, "mcp", name)
    const prefix = namespace(name)
    let rules: Rule[] | undefined
    let grouped = false
    let projectMode:ProfileMode = "fixed"
    let installedMode:ProfileMode = "none"
    let lower: {file:string; rules:Rule[]} | undefined
    let source = file
    let fallback: Effect = restriction ?? "ask"
    let authoritative = false
    let legacy: NonNullable<ReturnType<typeof readLegacyRules>>[] = []
    if (definition?.disabled || status.get(name) === "disabled" || !definition) {
      fallback = "deny"
      source = `MCP ${name}: отключён или удалён`
      authoritative = true
    } else {
      try {
        legacy = roots.flatMap(directory => readLegacyRules(directory, prefix, name) ?? [])
        const saved = loadRules(file)
        if (saved?.rules && !saved.pinOnly) {
          rules = scopedRules(saved.rules, prefix, name)
          grouped = saved.pinOnly === false
          if (grouped) {
            if (canAllow && !legacy.length) projectMode = "grouped"
            const installed = installedMcpRules(policyRoot, name)
            if (installed) {
              installedMode = installed.mode
              lower = {file:installed.file, rules:scopedRules(installed.rules, prefix, name)}
              grouped = installed.mode === "grouped"
            }
          }
          authoritative = true
        } else if (legacy.length) {
          fallback = unverifiedMcp
          authoritative = true
          source = `${legacy.map(entry => entry.file).join(", ")}: старые разрешения allow требуют привязки`
        } else {
          if (canAllow) projectMode = "none"
          const installed = installedMcpRules(policyRoot, name)
          if (installed) {
            installedMode = installed.mode
            rules = scopedRules(installed.rules, prefix, name)
            grouped = installed.mode === "grouped"
            authoritative = true
            source = installed.file
          } else {
            authoritative = !canAllow
            source = `MCP ${name}: базовое правило`
          }
        }
      } catch (error) {
        projectMode = "fixed"
        rules = lower = undefined
        grouped = false
        fallback = "deny"
        authoritative = true
        source += `: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    fallback = profileFallback(projectMode, installedMode, fallback)
    return {name, identity, file, prefix, rules, lower, grouped, projectMode, legacy, fallback, authoritative, source, canAllow, restriction, status: status.get(name)}
  })

  const pluginRules = plugins.flatMap(plugin => {
    const name = plugin.id
    if (!name || name === "muagba.base") return []
    const identity = `plugin:${name}`
    const file = ruleFile(policyRoot, "plugins", name)
    const active = plugin.state?.status === "active"
    const lower = join(policyRoot, installedPolicyDir, "plugins", `${encodeURIComponent(name)}.yaml`)
    const profiles = active ? [pluginProfile(file,false),pluginProfile(lower,true)] : []
    return [{name, identity, file, profiles}]
  })
  return {
    connections: [
      ...mcp.map(({name, file, status, fallback, canAllow, projectMode}) =>
        ({kind:"mcp", name, file, status, fallback, canAllow, projectMode})),
      ...pluginRules.map(({name, file}) => ({kind:"plugin", name, file})),
    ],
    decision(action: string, resources: readonly string[]): ConnectionDecision | undefined {
      const candidates = mcp.filter(connection => action.startsWith(connection.prefix))
      if (candidates.length > 1)
        return {effect:"deny", authoritative:true, source:`неоднозначное имя инструмента ${action}`}
      const server = candidates[0]
      // OpenCode joins server and method with "_". A longer namespace
      // must never inherit the agent server's read permissions.
      if (action.startsWith("narta-agent_") && server?.name !== "narta-agent")
        return {effect:"deny", authoritative:true, source:"Не подтверждено подключение narta-agent"}
      if (server) {
        const subjects = resources.length ? resources : ["*"]
        const primary = subjects.map(resource => server.rules && matchingRule(server.rules, action, [resource]))
        const matches = primary.map((rule,i) => rule ?? (server.lower && matchingRule(server.lower.rules,action,[subjects[i]])))
        const effects = matches.map(rule => rule?.effect ?? server.fallback)
        const strongest = effects.reduce((a, b) => rank[a] > rank[b] ? a : b)
        const legacy = server.legacy.flatMap(entry => {
          // A legacy grant is not an exception to a legacy restriction after migration.
          const applicable = entry.rules.filter(rule => ruleMatches(rule.action, action) &&
            (!resources.length || resources.some(resource => resource === "*" || ruleMatches(rule.resource, resource))))
          return applicable.map(rule => ({effect:rule.effect, source:entry.file, authoritative:true}))
        }).sort((a, b) => rank[b.effect] - rank[a.effect])[0]
        const minimum = server.restriction && {effect:server.restriction, source:server.source, authoritative:true}
        const boundary = minimum && (!legacy || rank[minimum.effect] > rank[legacy.effect]) ? minimum : legacy
        if (boundary && rank[boundary.effect] >= rank[strongest]) return {...boundary,identity:server.identity}
        // Keep the independent minimum even if a stricter file decision
        // currently hides it. A later role, mode or local rule can replace it.
        const effect = strongest
        // A grouped profile has no opinion on unrelated tools. A legacy
        // rules array (including []) retains its mandatory confirmation.
        const source = primary.some(Boolean) ? server.source : server.lower?.file ?? server.source
        const layer = matches.every(Boolean) ? source === server.file ? "connection" : "defaults"
          : !server.authoritative || (server.grouped && server.canAllow && !server.legacy.length) ? "fallback" : undefined
        return {effect, source, authoritative:server.authoritative, layer, boundary, identity:server.identity}
      }
      let strongest: ConnectionDecision | undefined
      const bindings = new Set<string>()
      let uncovered = false
      for (const resource of resources.length ? resources : ["*"]) {
        let selected: ConnectionDecision | undefined
        for (const plugin of pluginRules) {
          for (const profile of plugin.profiles) {
            if (!profile) continue
            const rule = matchingRule(profile.rules,action,[resource])
            if (!rule) continue
            bindings.add(JSON.stringify([plugin.name,plugin.identity]))
            const {effect} = rule
            const source = profile.file
            const layer = source === plugin.file ? "connection" : "defaults"
            if (!selected || (selected.layer === layer ? rank[effect] > rank[selected.effect] : layer === "connection")) {
              selected = {effect,source,layer}
            }
            break
          }
        }
        if (!selected) uncovered = true
        else if (!strongest || rank[selected.effect] > rank[strongest.effect] ||
            (selected.effect === strongest.effect && selected.authoritative)) strongest = selected
      }
      if (!strongest || (uncovered && strongest.effect === "allow")) return
      return {...strongest,identity:JSON.stringify([...bindings].sort())}
    },
  }
}
