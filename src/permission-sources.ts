import { existsSync, lstatSync, readFileSync, readdirSync, type Dirent } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { readPermissionRules, type PermissionSource } from "./permissions-config.ts"
import { mcpRestriction, trustedFallback } from "./permissions/connection-rules.ts"

type Plugin = {
  id?: string
  state?: {status: string}
  source: {type: string; path?: string; target?: string; version?: string}
}
type Mcp = { name: string; status: { type?: string; status?: string } }
type McpConfig = { type: string; cwd?: string; command?: string[]; disabled?: boolean }

function canonicalPackage(target: string) {
  return target.replace(/^git\+https:\/\/github\.com\//, "github:").replace(/\.git(?=#|$)/, "")
}

function packageRoot(cache: string, target: string, revision: string) {
  let entries: Dirent[]
  try {
    entries = readdirSync(cache, {withFileTypes:true})
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = join(cache, entry.name)
    for (const instance of readdirSync(directory, {withFileTypes:true})) {
      if (!instance.isDirectory()) continue
      const installation = join(directory, instance.name)
      const lockFile = join(installation, "package-lock.json")
      if (!existsSync(lockFile)) continue
      let lock
      try { lock = JSON.parse(readFileSync(lockFile,"utf8")) } catch { continue }
      for (const [name, spec] of Object.entries(lock.packages?.[""]?.dependencies ?? {})) {
        if (typeof spec !== "string" ||
            (canonicalPackage(spec) !== canonicalPackage(target) && `${name}@${spec}` !== target && name !== target) ||
            !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) continue
        const key = `node_modules/${name}`
        const pkg = lock.packages[key]
        if (pkg && (pkg.resolved?.split("#").at(-1)?.split("::")[0] === revision || pkg.version === revision) &&
            existsSync(join(installation,key,"package.json"))) return join(installation,key)
      }
    }
  }
}

function pluginRules(plugin: Plugin, cache: string): PermissionSource | undefined {
  const {source} = plugin
  if (!plugin.id || plugin.id === "muagba.base" || !["local","package"].includes(source.type) ||
      plugin.state?.status !== "active") return
  let directory: string | undefined
  if (source.type === "local" && source.path && isAbsolute(source.path)) {
    directory = lstatSync(source.path).isDirectory() ? source.path : dirname(source.path)
  } else if (source.target && source.version) {
    directory = packageRoot(cache,source.target,source.version)
  }
  if (!directory) throw new Error(`не найден установленный пакет ${plugin.id}`)
  const file = join(directory,"opencode.jsonc")
  return existsSync(file) ? {name:`Плагин ${plugin.id}`, rules:readPermissionRules(readFileSync(file,"utf8")) ?? []} : undefined
}

function mcpRules(root: string, server: Mcp, config?: McpConfig): PermissionSource | undefined {
  const status = (server.status.type ?? server.status.status ?? "").toLowerCase()
  if (config?.disabled || status === "disabled") return
  const namespace = server.name.replace(/[^A-Za-z0-9_-]/g, "_")
  if (!namespace) throw new Error("неверное имя MCP")
  // Remote installations publish their rules to the owner, who can place
  // the file here without duplicating connection settings or credentials.
  const managed = join(root,".opencode/mcp-permissions",namespace,"opencode.jsonc")
  const working = config?.type === "local" && config.cwd ? resolve(root,config.cwd) : undefined
  const executable = config?.type === "local" && config.command?.[0]
  const beside = executable && isAbsolute(executable) ? dirname(executable) : undefined
  const file = [managed, ...(working && working !== root ? [join(working,"opencode.jsonc")] : []),
    ...(beside && !relative(root,beside).startsWith("..") ? [join(beside,"opencode.jsonc")] : [])]
    .find(path => existsSync(path))
  const declared = file ? readPermissionRules(readFileSync(file,"utf8")) : undefined
  const prefix = `${namespace}_`
  const restriction = mcpRestriction(server.name,status === "connected")
  const rules = declared?.map(rule => {
    const action = rule.action === "*" ? `${prefix}*` : rule.action
    if (!action.startsWith(prefix)) throw new Error(`MCP ${server.name}: правило вне своего набора инструментов`)
    return {action,resource:rule.resource,effect:rule.effect === "deny" ? rule.effect : restriction ?? rule.effect}
  }) ?? [{action:`${prefix}*`,resource:"*",effect:restriction ?? trustedFallback}]
  return {name:`MCP ${server.name}`, rules}
}

export function collectPermissionSources(root: string, plugins: Plugin[], servers: Mcp[],
    config: Map<string,McpConfig>, cache = join(process.env.XDG_CACHE_HOME || join(homedir(),".cache"),"opencode/npm")) {
  const sources: PermissionSource[] = []
  for (const plugin of plugins.toSorted((a,b) => (a.id ?? "").localeCompare(b.id ?? ""))) {
    const source = pluginRules(plugin,cache)
    if (source) sources.push(source)
  }
  const namespaces = new Set<string>()
  for (const server of servers.toSorted((a,b) => a.name.localeCompare(b.name))) {
    const normalized = server.name.replace(/[^A-Za-z0-9_-]/g, "_")
    if (namespaces.has(normalized)) throw new Error(`несколько MCP с именем ${normalized}`)
    namespaces.add(normalized)
    const source = mcpRules(root,server,config.get(server.name))
    if (source) sources.push(source)
  }
  return sources
}
