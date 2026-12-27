import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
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
  // Only ordinary matches participate in file ordering. Identity checks,
  // missing trust, mandatory confirmations and legacy restrictions do not.
  layer?: "defaults" | "connection" | "fallback"
  boundary?: {effect: Effect; source: string}
}
const rank = { allow: 0, ask: 1, deny: 2 }
const groupOrder = (Object.keys(rank) as Effect[]).sort((a, b) => rank[a] - rank[b])
const defaults = readConfiguration(join(import.meta.dirname, "defaults/connections.yaml"), defaultsSchema)
const requireConfirmation = new Set(defaults.requireConfirmation as string[])
export const trustedFallback = defaults.trustedFallback as Effect
const groupedFallback = defaults.groupedFallback as "ask" | "deny"
const changedPlugin = defaults.changedPlugin as "ask" | "deny"
export const unverifiedMcp = defaults.unverifiedMcp as "ask" | "deny"
export function mcpRestriction(name:string, connected:boolean) {
  if (!connected) return unverifiedMcp
  if (requireConfirmation.has(name)) return "ask" as const
}
export type ProfileMode = "fixed" | "grouped" | "none" | "unverified"
export function profileFallback(project:ProfileMode, installed:ProfileMode, fixed:Effect) {
  if (installed === "unverified") return fixed === "deny" ? fixed : unverifiedMcp
  if (project === "fixed") return fixed
  if (installed === "fixed") return "ask"
  return project === "grouped" || installed === "grouped" ? groupedFallback : trustedFallback
}
export const connectionPolicyDir = ".muagba/permissions"
export const installedPolicyDir = ".muagba/defaults/permissions"
export const legacyMcpPolicyDir = ".opencode/mcp-permissions"
const namespace = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_") + "_"
const stable = (_: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
    : value

// Only the fingerprint is displayed. The source definition (including any
// credential bindings) is never written to a policy file or a log by MUAGBA.
const fingerprint = (target: unknown) => `sha256:${createHash("sha256").update(JSON.stringify(target, stable)).digest("hex")}`

function portablePath(root: string, path: string) {
  const rel = relative(root, path)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
    ? `./${rel.split(sep).join("/")}` : path
}

export function mcpIdentity(root: string, definition: McpDefinition | undefined) {
  if (definition?.type === "local" && definition.command?.length) {
    const cwd = resolve(root, definition.cwd ?? ".")
    const command = definition.command.map(arg => isAbsolute(arg) ? portablePath(root, arg) : arg)
    return fingerprint(["mcp", "local", portablePath(root, cwd), command, definition.environment, definition.protocol])
  }
  if (definition?.type === "remote" && definition.url)
    return fingerprint(["mcp", "remote", definition.url, definition.identity, definition.headers,
      definition.oauth, definition.protocol])
}

function pluginIdentity(root: string, plugin: PluginInventory) {
  const { type, path, target, version } = plugin.source
  if (type === "local" && path && isAbsolute(path))
    return fingerprint(["plugin", "local", portablePath(root, path)])
  if (type === "package" && target && version)
    return fingerprint(["plugin", "package", target, version, path && (isAbsolute(path) ? portablePath(root, path) : path)])
}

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
function installedMcpRules(root: string, name: string, identity?: string) {
  const file = join(root, installedPolicyDir, "mcp", `${encodeURIComponent(name)}.yaml`)
  const saved = loadRules(file, identity)
  if (!saved) return
  // An identity-only supply pins the server but leaves policy untouched.
  // Explicit rules: [] (including 0.7.2) and mismatches still require ask.
  if (saved.pinOnly) return
  const mode:ProfileMode = saved.changed ? "unverified" : saved.pinOnly === false ? "grouped" : "fixed"
  return {file, mode, rules: saved.rules?.filter(rule => rule.effect !== "allow") ?? []}
}

function loadRules(file: string, identity?: string) {
  const stat = lstatSync(file, {throwIfNoEntry:false})
  if (!stat) return
  if (!stat.isFile() || realpathSync(file) !== file) throw new Error(`${file}: ожидается обычный файл правил`)
  const values = readConfiguration(file, schema)
  if (values.identity === undefined) return
  const rules = values.rules !== undefined ? values.rules as Rule[] : groupOrder.flatMap(effect => {
    const group = (values[effect] ?? []) as {tool: string}[]
    return group.map(({tool}) => ({action: tool, resource: "*", effect}))
  })
  if (values.identity !== identity) return {changed:true as const, stale:rules}
  return {rules, pinOnly: values.rules === undefined ? groupOrder.every(group => values[group] === undefined) : undefined}
}

function pluginProfile(file:string, identity:string | undefined, installed:boolean) {
  const saved = loadRules(file,identity)
  if (!saved) return
  if (saved.changed) {
    // Keep only the scope of old grants, never their authority.
    const rules = saved.stale.filter(rule => !installed || rule.effect !== "allow")
      .map(rule => ({...rule, effect:rule.effect === "deny" ? rule.effect : changedPlugin}))
    return {file,rules,changed:true}
  }
  return {file, rules:installed ? saved.rules.filter(rule=>rule.effect !== "allow") : saved.rules, changed:false}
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
    const identity = mcpIdentity(root, definition)
    const restriction = mcpRestriction(name, !!identity && status.get(name) === "connected")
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
        const saved = loadRules(file, identity)
        if (saved?.changed) {
          fallback = unverifiedMcp
          authoritative = true
          source += ": идентичность подключения изменилась"
        } else if (saved?.rules) {
          rules = scopedRules(saved.rules, prefix, name)
          grouped = saved.pinOnly === false
          if (grouped) {
            if (canAllow && !legacy.length) projectMode = "grouped"
            const installed = installedMcpRules(policyRoot, name, identity)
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
          const installed = installedMcpRules(policyRoot, name, identity)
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
    const identity = pluginIdentity(root, plugin)
    const file = ruleFile(policyRoot, "plugins", name)
    const active = plugin.state?.status === "active"
    const lower = join(policyRoot, installedPolicyDir, "plugins", `${encodeURIComponent(name)}.yaml`)
    const profiles = active ? [pluginProfile(file,identity,false),pluginProfile(lower,identity,true)] : []
    return [{name, identity, file, profiles}]
  })
  return {
    connections: [
      ...mcp.map(({name, identity, file, status, fallback, canAllow, projectMode}) =>
        ({kind:"mcp", name, identity, file, status, fallback, canAllow, projectMode})),
      ...pluginRules.map(({name, identity, file}) => ({kind:"plugin", name, identity, file})),
    ],
    decision(action: string, resources: readonly string[]): ConnectionDecision | undefined {
      const candidates = mcp.filter(connection => action.startsWith(connection.prefix))
      if (candidates.length > 1)
        return {effect:"deny", authoritative:true, source:`неоднозначное имя инструмента ${action}`}
      const server = candidates[0]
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
        let boundary: ConnectionDecision | undefined
        for (const plugin of pluginRules) {
          for (const profile of plugin.profiles) {
            if (!profile) continue
            const rule = matchingRule(profile.rules,action,[resource])
            if (!rule) continue
            bindings.add(JSON.stringify([plugin.name,plugin.identity]))
            const {effect} = rule
            const source = profile.file
            const layer = source === plugin.file ? "connection" : "defaults"
            if (profile.changed) {
              if (!boundary || rank[effect] > rank[boundary.effect])
                boundary = {effect,source:`${source}: идентичность плагина изменилась`,authoritative:true}
              // Stale grants cannot supersede restrictions in the installed copy.
              continue
            }
            if (!selected || (selected.layer === layer ? rank[effect] > rank[selected.effect] : layer === "connection")) {
              selected = {effect,source,layer}
            }
            break
          }
        }
        if (boundary) {
          if (!selected || rank[boundary.effect] >= rank[selected.effect]) selected = boundary
          else selected.boundary = boundary
        }
        if (!selected) uncovered = true
        else if (!strongest || rank[selected.effect] > rank[strongest.effect] ||
            (selected.effect === strongest.effect && selected.authoritative)) strongest = selected
      }
      if (!strongest || (uncovered && strongest.effect === "allow")) return
      return {...strongest,identity:fingerprint([...bindings].sort())}
    },
  }
}
