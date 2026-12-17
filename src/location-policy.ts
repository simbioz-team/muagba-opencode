import { execFile, execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"
import { modelName } from "./routing.ts"

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], {encoding:"utf8", stdio:["ignore","pipe","ignore"]}).trimEnd()

// ctx.agent.list() is bound to the calling Location. Never include API output
// (in particular /config or execFile's stderr) in an attempt or error message.
async function query(endpoint: string, directory: string) {
  try {
    const path = `/api/${endpoint}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
    const {stdout} = await promisify(execFile)("opencode", ["api", "get", path],
      {timeout: 20000, maxBuffer: 8 * 1024 * 1024, encoding:"utf8"})
    return JSON.parse(stdout)
  } catch {
    throw new Error(`Cannot verify /api/${endpoint} for ${directory}`)
  }
}

function exists(path: string) {
  const stat = lstatSync(path, {throwIfNoEntry:false})
  if (stat?.isSymbolicLink()) throw new Error(`Unexpected symlink: ${path}`)
  return !!stat
}

function read(path: string) {
  if (!exists(path)) return
  try { return JSON.parse(readFileSync(path, "utf8")) }
  catch { throw new Error(`Invalid JSON: ${path}`) }
}

function create(path: string, data: object) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", {flag:"wx", mode:0o600})
}

const modelPattern = /^[\w.-]+\/[\w./:-]+(?:#[\w.-]+)?$/
function routing(main: string) {
  const data = read(join(main, ".opencode/routing.json"))
  if (data === undefined) return
  if (data?.version !== 1 || !data.profiles) throw new Error("Invalid routing policy")
  const profiles: Record<string, Record<string, string[]>> = {}
  for (const profile of ["fast","standard","advanced","expert"]) {
    if (!data.profiles[profile]) continue
    const group = profiles[profile] = {} as Record<string, string[]>
    for (const effort of ["minimal","low","normal","high","maximum"]) {
      const refs = data.profiles[profile][effort]
      if (refs === undefined) continue
      if (!Array.isArray(refs) || refs.some(ref => typeof ref !== "string" || !modelPattern.test(ref)))
        throw new Error("Invalid routing model")
      group[effort] = refs
    }
  }
  const limits = Object.fromEntries(["workers","writers","experts","attempts"]
    .filter(key => Number.isSafeInteger(data.limits?.[key])).map(key => [key, data.limits[key]]))
  return {version:1, profiles, ...(data.limits ? {limits} : {})}
}

const readOnly = /^(architect|researcher(-light)?|reviewer(-deep)?|acceptance)$/

async function siblingConfig(main:string, api:typeof query) {
  const docs = await api("config",main)
  const config = docs.find((d:any) => d.path === join(main,"opencode.jsonc") || d.path === join(main,"opencode.json"))?.info
  const target = config?.plugins?.find((p:unknown) => typeof p === "string" &&
    /^(git\+https:\/\/github\.com\/|github:)simbioz-team\/muagba-opencode(?:\.git)?(?:#[\w./-]+)?$/.test(p))
  if (!target || config.policies) throw new Error("Cannot inherit project plugin or policies safely")
  const agents:Record<string,unknown> = {}
  for (const [id,agent] of Object.entries<any>(config.agents ?? {})) {
    const m = agent.model
    const ref = typeof m === "string" ? m : m && modelName({...m,id:m.model ?? m.id})
    if (agent.disabled) agents[id] = {disabled:true}
    else if (ref && modelPattern.test(ref) || agent.permissions)
      agents[id] = {...(ref && modelPattern.test(ref) ? {model:ref} : {}), permissions:agent.permissions ?? []}
  }
  return {plugins:[target],agents,permissions:config.permissions ?? []}
}

// Verify the same settings provisionSibling is allowed to copy. Read only the
// root's live config; inspecting another Location must not start its plugins.
export async function matchingSiblingPolicy(main:string, dir:string, api = query) {
  if (dir === main || dirname(dir) !== dirname(main)) return false
  const local = join(dir,".opencode")
  try {
    const expected = await siblingConfig(main,api)
    exists(local)
    if (exists(join(dir,"opencode.json")) ||
        ["opencode.json","opencode.jsonc","agents","agent","permissions.json","policies.json"]
          .some(name => exists(join(local,name)))) return false
    const sourceRules = join(main,".opencode/branch-rules.json")
    const targetRules = join(local,"branch-rules.json")
    if (exists(sourceRules) !== exists(targetRules) ||
        (exists(sourceRules) && !readFileSync(sourceRules).equals(readFileSync(targetRules)))) return false
    return isDeepStrictEqual(read(join(dir,"opencode.jsonc")),expected)
  } catch { return false }
}

// Native session.move and plain git worktree add bypass the managed dispatcher.
// Materialize before OpenCode opens the sibling, without starting a Location for it.
export async function provisionSibling(main:string, directory:string, api = query) {
  const dir = resolve(directory)
  if (!relative(main,dir).startsWith("../") || !exists(dir) || realpathSync(dir) !== dir ||
      !exists(join(dir,".git")) || !exists(join(main,".opencode/permissions.json"))) return
  if (!git(main,"worktree","list","--porcelain","-z").split("\0").includes(`worktree ${dir}`) ||
      git(dir,"rev-parse","--path-format=absolute","--git-common-dir") !== join(main,".git")) return
  const local = join(dir,".opencode")
  exists(local)
  for (const base of [dir,local]) for (const file of ["opencode.json","opencode.jsonc"])
    if (exists(join(base,file))) return
  const config = await siblingConfig(main,api)
  if (realpathSync(dir) !== dir || git(dir,"rev-parse","--path-format=absolute","--git-common-dir") !== join(main,".git"))
    throw new Error("Worktree changed during preparation")
  if (!exists(local)) mkdirSync(local)
  for (const file of ["protected-paths.txt","branch-rules.json","invariants.md"]) {
    const source = join(main,".opencode",file)
    if (exists(source) && !exists(join(local,file)))
      writeFileSync(join(local,file),readFileSync(source),{flag:"wx",mode:0o600})
  }
  const routes = routing(main)
  if (routes && !exists(join(local,"routing.json"))) create(join(local,"routing.json"),routes)
  create(join(dir,"opencode.jsonc"),config)
}

/** Call before creating a worker, then call the returned guard after move, before prompt. */
export async function prepareLocation(ctx: any, root: string, directory: string, agent: string, api = query,
    assignedModel?: string | null) {
  const noop = async (_child: any, _parentID: string) => {}
  let main: string
  try { main = dirname(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")) }
  catch { return noop }
  const policyFile = join(main, ".opencode/permissions.json")
  if (!lstatSync(policyFile, {throwIfNoEntry:false})) return noop
  exists(join(main, ".opencode"))
  const policy = read(policyFile)
  if (policy?.version !== 1) return noop
  const projectID = ctx.location.project?.id
  const dir = join(directory, ".opencode")
  const path = join(dir, "routing.json")
  const routes = routing(main)

  function checkTree() {
    if (!projectID || realpathSync(directory) !== directory ||
        !git(main, "worktree", "list", "--porcelain", "-z").split("\0").includes(`worktree ${directory}`) ||
        git(directory, "rev-parse", "--show-toplevel") !== directory ||
        git(directory, "rev-parse", "--path-format=absolute", "--git-common-dir") !== join(main, ".git"))
      throw new Error(`Unexpected worktree: ${directory}`)
    exists(dir)
    for (const base of [directory, dir]) for (const file of ["opencode.json","opencode.jsonc"]) exists(join(base, file))
  }
  checkTree()
  async function snapshot(location: string) {
    const [where, config] = await Promise.all(["location","config"].map(name => api(name, location)))
    // The plugin context is bound to the calling directory in 2.5.1.
    // A cold Location can briefly return empty registries.
    const registry = (name: string) => api(name,location)
    let [plugins, agents] = await Promise.all([registry("plugin"), registry("agent")])
    for (let i=0; i<6 && (!plugins?.data?.length || !agents?.data?.length); i++) {
      await new Promise(resolve => setTimeout(resolve, 100 * (i+1)))
      ;[plugins, agents] = await Promise.all([registry("plugin"), registry("agent")])
    }
    if (where?.directory !== location || where.project?.id !== projectID || where.project.canonical !== main ||
        plugins?.location?.directory !== location || agents?.location?.directory !== location || !Array.isArray(config))
      throw new Error(`Unexpected project or Location: ${location}`)
    const plugin = plugins.data.find((p: any) => p.id === "muagba.base" && p.state?.status === "active")
    if (plugin?.state?.status !== "active" || !(plugin.source?.version ||
        (plugin.source?.type === "local" && isAbsolute(plugin.source.path ?? ""))))
      throw new Error(`MUAGBA inactive or unversioned in ${location}; check /reload`)
    const role = agents.data.find((r: any) => r.id === agent)
    if (role?.mode !== "subagent" || !Array.isArray(role.permissions))
      throw new Error(`Missing role ${agent} in ${location}`)
    if (readOnly.test(agent)) {
      const edit = role.permissions.filter((rule: any) => rule.action === "edit" || rule.action === "*")
      const deny = edit.findLastIndex((r: any) => r.resource === "*" && r.effect === "deny")
      if (deny < 0 || edit.slice(deny+1).some((r: any) => r.effect !== "deny"))
        throw new Error(`Missing edit deny for ${agent}`)
    }
    const restrictions = config.flatMap(doc => doc.info?.permissions || doc.info?.policies
      ? [[doc.info.permissions, doc.info.policies]] : [])
    const permissions = role.permissions.map((rule: any) =>
      rule.action === "shell" && rule.resource.startsWith(`git -C ${location} `)
        ? {...rule, resource: `git -C <location> ${rule.resource.slice(location.length + 8)}`}
        : rule)
    // Nested tracked opencode.jsonc repeats the parent's rules. Last match
    // wins, so earlier identical rules are redundant; keep ordering of the rest.
    const unique = (items: any[]) => items.filter((r,i) =>
      !items.slice(i+1).some(next => isDeepStrictEqual(r,next)))
    return {source:plugin.source, role:{...role,permissions:unique(permissions)}, restrictions:unique(restrictions)}
  }

  const expected = await snapshot(main)
  checkTree()
  if (directory !== main) {
    if (relative(main,directory).startsWith("../") &&
        (exists(join(main,"opencode.jsonc")) || exists(join(main,"opencode.json"))))
      await provisionSibling(main,directory,api)
    if (!exists(dir)) mkdirSync(dir)
    if (routes && !exists(path)) {
      create(path, routes)
    }
    // Nested trees inherit main's JSONC. For siblings, never duplicate the
    // whole config (providers, MCP credentials, personal permissions, etc).
    if (relative(main, directory).startsWith("../") &&
        ![directory, dir].some(base => ["opencode.json","opencode.jsonc"].some(f => exists(join(base,f))))) {
      const target = expected.source.target ?? expected.source.path
      if (typeof target !== "string" || !(isAbsolute(target) ||
          /^(git\+https:\/\/github\.com\/|github:)simbioz-team\/muagba-opencode(?:\.git)?(?:#[\w./-]+)?$/.test(target)))
        throw new Error("Cannot safely install MUAGBA; configure plugin in target Location")
      const model = modelName(expected.role.model)
      if (model && !modelPattern.test(model)) throw new Error("Invalid role model")
      create(join(directory, "opencode.jsonc"), {plugins:[target], ...(model ? {agents:{[agent]:{model}}} : {})})
    }
  }
  async function check() {
    checkTree()
    if (!isDeepStrictEqual(policy, read(policyFile)) || !isDeepStrictEqual(routes, routing(main)) ||
        (directory !== main && !isDeepStrictEqual(routes, read(path))))
      throw new Error("Changed permissions or routing policy; check /reload")
    if (!isDeepStrictEqual(expected, await snapshot(directory)))
      throw new Error(`MUAGBA plugin, restrictions or role ${agent} differ in ${directory}; check /reload`)
  }
  await check()
  return async (child: any, parentID: string) => {
    await check()
    const actual = await ctx.session.get({sessionID:child.id})
    if (actual.id !== child.id || actual.projectID !== projectID || actual.parentID !== parentID || actual.agent !== agent ||
        actual.location?.directory !== directory ||
        modelName(actual.model) !== (assignedModel ?? modelName(expected.role.model) ?? modelName(child.model)) ||
        !isDeepStrictEqual(actual.permissions, child.permissions))
      throw new Error(`Unexpected session after move for ${agent}`)
  }
}
