import { daytime, protectedOperand, rx, settings, simpleDiagnostic, secretArgument } from "./permissions/legacy/settings.ts"
import { fallbackOffset, permissionMatches } from "./policy.ts"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { homedir } from "node:os"
import { readConfiguration } from "./configuration/index.ts"
import schema from "./permissions/legacy/policy.schema.json" with { type: "json" }
import { ruleMatches } from "./night.ts"
import { isRoutineShell, routineShell } from "./routine-shell.ts"
import { pinnedWorktreeCheck } from "./permissions/legacy/worktree-check.ts"

export type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" }
const legacy = readConfiguration(join(import.meta.dirname, "permissions/legacy/policy.yaml"), schema) as {
  readers: string[]; writers: string[]; owner: string; reviewers: string[]
  access: Record<string, "owner" | "writers" | "reviewers" | "none">
  fallback: Rule; writerRules: Rule[]; readerRules: Rule[]
  baseShell: string[]; commonActions: string[]; ownerShell: string[]; ownerActions: string[]
  checks: string[]; dockerRead: string[]; dockerWrite: string[]; chmod: string; launcher: string
  pipefail: string[]; inspection: string[]
}
export const readers = new Set(legacy.readers.flatMap(id => id === "$reviewers" ? legacy.reviewers : [id]))
export const writers = new Set([legacy.owner, ...legacy.writers])
export const {owner, launcher, baseShell} = legacy
if ([...readers].some(id => writers.has(id)) || legacy.reviewers.some(id => !readers.has(id)) ||
    settings.builtinReaders.some(id => readers.has(id) || writers.has(id)) ||
    legacy.dockerRead.some(op => legacy.dockerWrite.includes(op)))
  throw new Error("legacy/policy.yaml: inconsistent role or Docker groups")

export function hasAccess(operation: keyof typeof schema.properties.access.properties, role: string) {
  switch (legacy.access[operation]) {
    case "writers": return writers.has(role)
    case "owner": return role === owner
    case "reviewers": return legacy.reviewers.includes(role)
    default: return false
  }
}
export const readerDenials = legacy.readerRules.filter(rule => rule.effect === "deny")

// A scoped denial still leaves other files writable. This classification
// controls isolation only: never grant a reader the permissions of a writer.
const deniesAllEdits = readerDenials.some(rule =>
  permissionMatches(rule.action, "edit") && /^\*+$/.test(rule.resource))

export function requiresWriterIsolation(role: string) {
  return writers.has(role) || (readers.has(role) && !deniesAllEdits)
}

export function readerDenied(role: string, action: string, resources: string[]) {
  return readers.has(role) && readerDenials.some(rule => permissionMatches(rule.action,action) &&
    (!resources.length || resources.some(value => permissionMatches(rule.resource,value,true))))
}
export function legacyReadOnlyRules() {
  return [
    ...legacy.commonActions.map(action => ({action, resource:"*", effect:"allow" as const})),
    ...legacy.readerRules.map(rule => ({...rule})),
  ]
}
export const inspection = legacy.inspection.flatMap(pattern =>
  pattern === "$checks" ? legacy.checks : pattern === "$pipefail" ? legacy.pipefail : [pattern])
const dockerOps = [...legacy.dockerRead, ...legacy.dockerWrite]
type Profile = {
  unittestRoots?: string[]
  inheritPython?: boolean
  unittestFlags?: string[]
  ownerShell?: string[]
  roles: string[]; checks?: string[]; skills?: string[]; tools?: string[]
  docker?: string[]; readBranches?: string[]; chmod?: boolean; checkArgs?: boolean; tmpFiles?: boolean
}
export type Policy = {
  version: 1; profiles: Profile[]; launchers?: Record<string,string>; auditShellRechecks?: boolean
  worktreeCheckSha256?: string
}

function digest(root: string, executable: string): string | undefined {
  const file = resolve(root,executable)
  try {
    if (!file.startsWith(root + "/") || realpathSync(file) !== file) return
    const bytes = readFileSync(file)
    const hash = createHash("sha256").update(bytes)
    if (executable === legacy.launcher && bytes.includes(settings.delegatedLauncher)) {
      const delegated = digest(root,"./"+settings.delegatedLauncher)
      if (!delegated) return
      hash.update(delegated)
    }
    return hash.digest("hex")
  } catch { return }
}

export function projectRoot(root: string) {
  try {
    const dir = execFileSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      {encoding:"utf8", stdio:["ignore","pipe","ignore"]}).trim()
    return dirname(realpathSync(dir))
  } catch { return root }
}

// Only the canonical checkout supplies policy. A task branch cannot opt itself in.
export function loadPolicy(main: string): Policy | undefined {
  const file = join(main, ".opencode", "permissions.json")
  if (!existsSync(file)) return
  if (realpathSync(file) !== file) throw new Error("permissions.json: symlink")
  const p = JSON.parse(readFileSync(file, "utf8"))
  if (p.version !== 1 || !Array.isArray(p.profiles)) throw new Error("Expected permissions v1 profiles")
  if (p.worktreeCheckSha256 !== undefined && (typeof p.worktreeCheckSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(p.worktreeCheckSha256)))
    throw new Error("worktreeCheckSha256: expected a lowercase SHA-256 digest")
  if (p.auditShellRechecks !== undefined && typeof p.auditShellRechecks !== "boolean")
    throw new Error("auditShellRechecks: expected boolean")
  p.launchers = Object.create(null)
  for (const profile of p.profiles) {
    if (profile.unittestRoots !== undefined && (!Array.isArray(profile.unittestRoots) ||
        profile.unittestRoots.some((s:unknown) => typeof s !== "string" ||
          !/^[\w][\w-]*(?:\/[\w][\w-]*)*$/.test(s))))
      throw new Error("unittestRoots: expected relative source directories")
    if (profile.inheritPython !== undefined && typeof profile.inheritPython !== "boolean")
      throw new Error("inheritPython: expected boolean")
    if (profile.unittestFlags !== undefined && (!Array.isArray(profile.unittestFlags) ||
        profile.unittestFlags.some((s:unknown) => typeof s !== "string" || !/^[A-Z][A-Z0-9_]*_TESTS=1$/.test(s))))
      throw new Error("unittestFlags: expected literal NAME_TESTS=1")
    if (profile.ownerShell !== undefined && (!Array.isArray(profile.ownerShell) ||
        profile.ownerShell.some((s:unknown) => typeof s !== "string" ||
          !/^[\w./-]+(?: [\w./-]+)*(?: \*)?$/.test(s))))
      throw new Error("ownerShell: expected command prefixes")
    if (!Array.isArray(profile.roles) || !profile.roles.length ||
        profile.roles.some((id: string) => !readers.has(id) && !writers.has(id)))
      throw new Error("Unknown permission role")
    for (const field of ["skills","checks","tools"]) {
      const entries = profile[field] ?? []
      if (!Array.isArray(entries) || entries.some((s: string) => typeof s !== "string" ||
          !(field === "checks" ? /^[\w./:@=-]+(?: [\w./:@=-]+)*$/ :
            field === "tools" ? /^[\w-]+_[\w-]+$/ : /^[\w-]+$/).test(s)))
        throw new Error(`Invalid ${field}: use exact names and literal commands`)
    }
    if (profile.docker !== undefined && (!Array.isArray(profile.docker) ||
        profile.docker.some((op: string) => !dockerOps.includes(op))))
      throw new Error(`docker: expected ${dockerOps.join(" or ")}`)
    if (profile.chmod !== undefined && typeof profile.chmod !== "boolean")
      throw new Error("chmod: expected boolean")
    if (profile.tmpFiles !== undefined && typeof profile.tmpFiles !== "boolean")
      throw new Error("tmpFiles: expected boolean")
    if (profile.checkArgs !== undefined && typeof profile.checkArgs !== "boolean")
      throw new Error("checkArgs: expected boolean")
    if (profile.readBranches !== undefined && (!Array.isArray(profile.readBranches) ||
        profile.readBranches.some((b: string) => typeof b !== "string" || !/^[\w][\w./-]*$/.test(b) || b.includes(".."))))
      throw new Error("readBranches: expected exact Git branch names")
    for (const cmd of profile.checks ?? []) {
      if (cmd.startsWith("./")) {
        const executable = cmd.split(" ")[0]
        p.launchers[executable] = digest(main,executable)
      } else if (!legacy.checks.includes(cmd)) {
        throw new Error("checks: use a project launcher starting with ./")
      }
    }
  }
  return p
}

function matches(pattern: string, value: string) {
  return pattern.endsWith(" *")
    ? value === pattern.slice(0,-2) || value.startsWith(pattern.slice(0,-1))
    : value === pattern
}

function inspectionGrant(command: string) {
  return inspection.some(pattern => matches(pattern,command))
}

// A relative operand must pass both in its invocation directory and in
// the registered checkout. Directory changes must not hide a path prefix.
function protectedTarget(cwd:string, path:string, checkout:string) {
  // Resolve the original traversal before collapsing '..': a symlink can
  // change its parent. Also check the lexical name for writes to links.
  const raw = path.startsWith("/") ? path : `${cwd}/${path}`
  const target = resolve(cwd,path)
  if (protectedOperand(path) || protectedOperand(relative(checkout,target))) return true
  let parent = raw
  while (!existsSync(parent)) {
    const next = dirname(parent)
    if (next === parent) return true
    parent = next
  }
  const actual = join(realpathSync.native(parent),raw.slice(parent.length))
  return protectedOperand(relative(checkout,actual)) ||
    (path.split("/").includes("..") && actual !== target)
}

export function protectedInvocation(command:string, cwd:string, checkout:string) {
  if (cwd !== checkout && (realpathSync.native(cwd) !== cwd || protectedTarget(cwd,".",checkout))) return true
  const words = command.match(/'[^']*'|"[^"]*"|\S+/g) ?? []
  return words.slice(1).some(word => {
    const operand = word.replace(/^['"]|['"]$/g,"").split("::")[0]
    return !operand.startsWith("-") && protectedTarget(cwd,operand,checkout)
  })
}

function inside(root: string, path: string) {
  try {
    const target = realpathSync.native(path.startsWith("/") ? path : `${root}/${path}`)
    return (target === root || target.startsWith(root + "/")) &&
      !protectedOperand(path) && !protectedOperand(relative(root,target))
  } catch { return false }
}

// Only literal files in a registered checkout of the explicitly assigned branch.
// Recheck on each call: switching/removing the branch revokes its scope.
function assignedFile(policy: Policy, role: string, root: string, path: string, search = false) {
  const branches = policy.profiles.filter(p => p.roles.includes(role)).flatMap(p => p.readBranches ?? [])
  if (!branches.length || !/^(?:\.\.\/|\/)/.test(path)) return false
  try {
    const file = resolve(root,path)
    if (realpathSync.native(path.startsWith("/") ? path : `${root}/${path}`) !== file) return false
    const stat = statSync(file)
    if (!stat.isFile() && !(search && stat.isDirectory())) return false
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C",cwd,...args],
      {encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:3000}).trimEnd()
    const tree = git(stat.isDirectory() ? file : dirname(file),"rev-parse","--show-toplevel")
    if (tree === root || !file.startsWith(tree + "/") ||
        file.slice(tree.length+1).split("/").some(part => part.startsWith("."))) return false
    const worktrees = git(root,"worktree","list","--porcelain","-z").split("\0\0")
    return worktrees.some(record => {
      const fields = record.split("\0")
      return fields[0] === `worktree ${tree}` && branches.some(branch => fields.includes(`branch refs/heads/${branch}`))
    })
  } catch { return false }
}

// Only direct invocations with literal paths. Validate all targets against
// registered checkouts, not the directory containing the checkouts.
function projectChmod(root: string, command: string, cwd: string) {
  const match = rx.chmod.exec(command)
  if (!match || /[\r\n]/.test(command)) return false
  const words = match[1].match(/'[\p{L}\p{N}_. /@+-]+'|"[\p{L}\p{N}_. /@+-]+"|[\p{L}\p{N}_./@+-]+/gu)
  if (!words || words.join(" ") !== match[1]) return false
  try {
    const trees = execFileSync("git",["-C",root,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:3000}).split("\0\0")
      .filter(record => !record.includes("\0prunable") && !record.includes("\0bare"))
      .map(record => record.split("\0")[0]).filter(line => line.startsWith("worktree ")).map(line => line.slice(9))
    const recursive = /^chmod +(?:-[vcf]+ +)*-[Rvcf]*R/.test(command)
    return words.every(word => {
      const path = word.replace(/^['"]|['"]$/g,"")
      if (path.startsWith("-") || rx.protectedPath.test(path) || path.split("/").includes(".git")) return false
      // Resolve before normalizing "..": a symlink can change its meaning.
      const raw = path.startsWith("/") ? path : `${cwd}/${path}`
      const actual = realpathSync.native(raw)
      if (actual !== resolve(cwd,path)) return false
      const stat = statSync(actual)
      if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) return false
      if (recursive && trees.some(dir => dir === actual || dir.startsWith(actual+"/"))) return false
      return trees.some(dir => (actual === dir || actual.startsWith(dir+"/")) &&
        realpathSync.native(dir) === dir && existsSync(join(dir,".git")))
    })
  } catch { return false }
}

// Revision syntax is not filesystem traversal. Only accept ranges between
// simple refs and explicitly enumerate read-only options, never Git globals.
function gitReview(cmd: string): boolean {
  const m = rx.gitReview.exec(cmd)
  if (!m || m[2] === "") return false
  const args = m[2] ?? ""
  const tree = m[1] === "ls-tree"
  const files = m[1] === "ls-files"
  if (files && !rx.gitFiles.test(cmd)) return false
  const tokens = args.match(tree ? /(?:--format=)?(?:'[^']*'|"[^"]*")|[^ '"]+/g :
    /(?:--format=)?'[^']*'|[^ ']+/g) ?? []
  if (tokens.join(" ") !== args) return false
  const ref = /^(?:[\w][\w/-]*(?:\.[\w/-]+)*(?:\^\d*|~\d+)*)(?:\.\.\.?[\w][\w/-]*(?:\.[\w/-]+)*(?:\^\d*|~\d+)*)?$/
  const file = (s: string) => /^(?:\.|[\w.][\w./-]*)$/.test(s) && !s.includes("..")
  let paths = false
  for (let i=0; i<tokens.length; i++) {
    const word = tokens[i]
    if (!word.startsWith("-") && protectedOperand(word.replace(/^'|'$/g,""))) return false
    if (paths) {
      if (!file(word)) return false
    } else if (word === "--") paths = true
    else if (files && word.startsWith("'")) {
      if (word.includes("..")) return false
    } else if (m[1] === "log" && tokens[i+1]?.startsWith("'") && rx.logOptions.test(`${word} ${tokens[i+1]}`)) {
      i++
    } else if (word.startsWith("-")) {
      if (tree) {
        // ls-tree only inspects an object. Accept its documented traversal and
        // formatting switches, including short flag bundles and literal formats.
        if (word === "--format" || word.startsWith("--format=")) {
          const format = word === "--format" ? tokens[++i] : word.slice("--format=".length)
          if (!format || !rx.treeOptions.test("--format") || !rx.gitFormat.test(`${m[1]} --format=${format}`)) return false
        } else if (!rx.treeOptions.test(word)) return false
        continue
      }
      if (m[1] === "status" && rx.statusOptions.test(word)) continue
      if (rx.gitOptions.test(word)) continue
      if (m[1] === "log" && rx.logOptions.test(word)) continue
      if (!rx.gitFormat.test(word)) return false
    } else if (!ref.test(word) && !file(word)) {
      const parts = word.split(":")
      if ((!tree && m[1] !== "show") || parts.length !== 2 || !ref.test(parts[0]) ||
          !file(parts[1]) || protectedOperand(parts[1])) return false
    }
  }
  return true
}

function tmpFile(policy:Policy, role:string, path:string, metadata = false) {
  if (!hasAccess("temporaryFiles",role) || !path.startsWith(settings.temporaryRoot) || !/^[\p{L}\p{N}_. /@+()[\]-]+$/u.test(path) ||
      rx.protectedPath.test(path) ||
      (!metadata && !policy.profiles.some(p=>p.roles.includes(role) && p.tmpFiles))) return false
  try {
    if (realpathSync.native(path) !== path) return false
    const stat = statSync(path)
    return (metadata && stat.isDirectory()) || (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.())
  } catch { return false }
}

// Context options may precede the pattern or follow a path. Keep quotes
// until after option classification: a quoted "--pre" is still an option.
function openCodePath(role:string, path:string, logs:boolean) {
  if (!hasAccess("logs",role)) return false
  const base = join(homedir(),settings.dataDirectory)
  const file = path.replace(/^~\//,homedir()+"/")
  if (file !== base && !file.startsWith(base+"/")) return false
  if (!(logs ? rx.logRead : rx.logMetadata).test(file === base ? "." : file.slice(base.length+1))) return false
  try { return realpathSync.native(file) === file } catch { return false }
}

function searchStage(policy: Policy, role:string, root:string, stage:string) {
  const words = stage.match(/'[^']*'|"[^"$`\\]*"|[\p{L}\p{N}_./:@+=,~-]+/gu)
  if (!words || words.join(" ") !== stage) return false
  const rg = words[0] === "rg"
  let pattern = false
  for (let i=1;i<words.length;i++) {
    const word = words[i]
    if (rx.searchOptions.test(word)) continue
    if (rx.contextOptions.test(word)) continue
    if (rx.contextArgument.test(word)) {
      if (!/^\d+$/.test(words[++i] ?? "")) return false
      continue
    }
    if (words[i+1]?.startsWith("'") && rx.searchOptions.test(`${words[0]} ${word} ${words[i+1]}`)) {
      i++
      continue
    }
    const value = word.replace(/^['"]|['"]$/g,"")
    if (!value || value.startsWith("-")) return false
    if (!pattern) { pattern = true; continue }
    if (rx.protectedPath.test(value)) return false
    if (rg && !word.startsWith("'") && !word.startsWith('"') && openCodePath(role,value,true)) continue
    if (!/^[\p{L}\p{N}_. /@+()[\]-]+$/u.test(value)) return false
    if (value.split("/").includes("..") || !inside(root,value)) {
      if (!tmpFile(policy,role,value) && !assignedFile(policy,role,root,value,rg)) return false
    }
  }
  return pattern
}

// ls -d reports the entry itself, including a Python symlink. Restrict
// brace expansion to literal venv names under registered Git roots.
function venvMetadata(root:string, stage:string) {
  const m = rx.metadataList.exec(stage)
  if (!m || !rx.metadataMarker.test(stage)) return false
  try {
    const records = execFileSync("git",["-C",root,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",timeout:3000}).split("\0\0")
    const roots = records.filter(r=>r.startsWith("worktree ") && !r.includes("\0prunable"))
      .map(r=>r.split("\0")[0].slice(9))
    return m[1].split(" ").every(path => {
      if (path.startsWith("-") || path.includes("..")) return false
      const brace = /^([^{}]*)\{([\w./-]+(?:,[\w./-]+)+)\}([^{}]*)$/.exec(path)
      const paths = brace ? brace[2].split(",").map(item=>brace[1]+item+brace[3]) : [path]
      return paths.every(value => {
        if (rx.protectedPath.test(value)) return false
        const target = resolve(root,value)
        if (!roots.some(dir=>target.startsWith(dir+"/") &&
            rx.metadataPath.test(target.slice(dir.length+1)))) return false
        let parent = dirname(target)
        while (!existsSync(parent)) parent = dirname(parent)
        return realpathSync.native(parent) === parent
      })
    })
  } catch { return false }
}

// Resource counters only, never process environments or full argv.
function counters(cmd:string) {
  const ps = /^ps -eo ([a-z=,]+)(?: --sort=-?([a-z]+))?$/.exec(cmd)
  return !!ps && ps[1].split(",").every(field => rx.processField.test(field)) &&
    (!ps[2] || rx.processField.test(ps[2]))
}

function ruffFiles(root:string, paths:string[], checkout:string) {
  // Expand only literal comma lists. Bound the total number of checks.
  for (let i=0; i<paths.length; i++) {
    const path = paths[i]
    if (!/^[\w][\w./{},-]*$/.test(path) || path.includes("..") || path.includes("/.")) return false
    const group = /\{([\w/-]+(?:,[\w/-]+)+)\}/.exec(path)
    if (group) {
      for (const item of group[1].split(",")) {
        if (paths.length >= 128) return false
        paths.push(path.replace(group[0],item))
      }
    } else {
      if (!rx.ruffFile.test(path) || protectedTarget(root,path,checkout)) return false
      try {
        const file = resolve(root,path)
        if (realpathSync.native(file) !== file || !lstatSync(file).isFile()) return false
      } catch { return false }
    }
  }
  return paths.length > 0
}

// OpenCode sends one resource per pipeline stage. Quoted pipes are data.
function diagnosticStage(policy: Policy, role: string, cmd: string, root: string, checkout = root): boolean {
  if (/[\n\r\0]/.test(cmd)) return false
  const raw = cmd.replace(/ +2>&1$/, "")
  const stage = raw.replace(/^PYTHONDONTWRITEBYTECODE=1 (?=uv run )/,"")
  if (stage !== raw && !inspectionGrant(raw)) return false
  // Broad OpenCode grants trigger a recheck, not access to every diagnostic.
  // Only these base-only operations and explicit profile grants stand alone.
  const base = baseShell.some(pattern=>matches(pattern,stage))
  if (base && (rx.baseInfo.test(stage) || rx.dockerStats.test(stage))) return true
  if (stage.startsWith("ruff ")) {
    const m = rx.ruff.exec(stage)
    return base && !!m && (hasAccess("ruffWrite",role) || rx.ruffRead.test(`ruff ${m[1]}${m[2] ?? ""}`)) &&
      ruffFiles(root,m[3].split(" "),checkout)
  }
  if (stage.startsWith("chmod ")) return matches(legacy.chmod,stage) && hasAccess("chmod",role) &&
    policy.profiles.some(p => p.roles.includes(role) && p.chmod) && projectChmod(root,stage,root)
  const docker = /^docker (\S+) (.+)$/.exec(stage.trimEnd())
  if (docker && dockerOps.includes(docker[1])) {
    if (!base || (legacy.dockerWrite.includes(docker[1]) && !hasAccess("dockerWrite",role))) return false
    const input = rx.inputFile.exec(stage)
    if (input?.[1]) return rx.dockerInput.test(input[1]) && !input[1].includes("<") &&
      tmpFile(policy,role,input[2] ?? input[3]) && diagnosticStage(policy,role,"docker exec "+input[1],root)
    return policy.profiles.some(p => p.roles.includes(role) && p.docker?.includes(docker[1])) &&
      /^(?:[\w./:@%+=,-]+|'[^']*'|"[^"$`\\]*")(?: +(?:[\w./:@%+=,-]+|'[^']*'|"[^"$`\\]*"))*$/.test(docker[2])
  }
  if (!inspectionGrant(stage)) return false
  if (base && legacy.checks.includes(stage)) return true
  if (simpleDiagnostic(stage)) return !stage.startsWith("git rev-parse ") || rx.gitGeneric.test(stage)
  if (/^git (branch|tag) /.test(stage) && stage.includes("'")) return rx.refs.test(stage)
  if (/^opencode(?: |$)/.test(stage)) {
    if (rx.opencode.test(stage)) return true
    return hasAccess("api",role) && rx.opencodeOwner.test(stage)
  }
  if (/^git grep /.test(stage)) {
    const m = rx.gitGrep.test(stage)
    return m && !stage.includes("..") && !stage.split(" ").some(word => rx.protectedPath.test(word.replace(/^'|'$/g,"")))
  }
  if (counters(stage)) return true
  if (rx.mergeTree.test(stage))
    return hasAccess("mergeTree",role)
  if (stage.startsWith("env ")) {
    const env = rx.pytestEnvironment.exec(stage)
    if (!env) return false
    if (env[1].includes("/")) {
      const base = projectRoot(root)
      const executable = relative(base,env[1])
      if (!rx.pytestExecutable.test("./"+executable) || env[1] !== join(base,executable) ||
          !env[1].startsWith(base+"/") || rx.protectedPath.test(executable)) return false
    } else if (!rx.pytestExecutable.test(env[1])) return false
    return diagnosticStage(policy,role,"uv run --no-sync pytest "+env[2],root)
  }
  if (stage.startsWith("ls ") && venvMetadata(root,stage)) return true
  if (/^printenv(?: |$)/.test(stage))
    return rx.printenv.test(stage)
  if (/^uv(?: |$)/.test(stage)) {
    if (rx.uv.test(stage)) return true
    if (stage.includes(" --locked") && !hasAccess("locked",role)) return false
    const run = rx.uvRun.exec(stage)
    if (!run) return false
    const dir = run[1] ?? run[2] ?? "."
    if (dir.startsWith("-") || dir.includes("..") || !inside(root,dir)) return false
    const args = run[4]?.split(" ") ?? []
    for (let i=0;i<args.length;i++) {
      const arg = args[i]
      if (run[3] === "mypy" && rx.mypyOptions.test(arg)) continue
      if (run[3].endsWith("pytest")) {
        if (i+1 < args.length && settings.pytestPairs.includes(`${arg} ${args[i+1]}`)) { i++; continue }
        if (settings.pytestFlags.includes(arg)) continue
        if (hasAccess("coverage",role) && rx.coverage.test(arg)) continue
      }
      if (rx.testOptions.test(arg)) continue
      if (!/^[\w.][\w./-]*(?:::\w+)*$/.test(arg) || arg.includes("..") ||
          !inside(root,join(dir,arg.split("::")[0]))) return false
    }
    return true
  }
  const tmp = rx.inputFile.exec(stage)
  if (tmp && !tmp[1] && tmpFile(policy,role,tmp[2] ?? tmp[3])) return true
  if (legacy.pipefail.includes(stage)) return true
  const list = rx.logList.exec(stage)
  if (list && !rx.protectedPath.test(list[1]) && openCodePath(role,list[1],false)) return true
  if (stage.startsWith("stat ")) {
    const m = rx.stat.exec(stage)
    if (!m) return false
    return m[1].split(" ").every(path => {
      if (path.startsWith("-") || rx.protectedPath.test(path)) return false
      if (!path.split("/").includes("..") && inside(root,path)) return true
      if (assignedFile(policy,role,root,path,true)) return true
      return tmpFile(policy,role,path,true)
    })
  }
  if (/^date(?: |$)/.test(stage)) {
    // Plain numeric positional arguments to date can set the system clock.
    return rx.date.test(stage)
  }
  if (/^(head|tail)(?: |$)/.test(stage)) {
    const words = stage.match(/'[^']+'|"[^"$`\\]+"|[^ ]+/g)
    if (!words || words.join(" ") !== stage) return false
    for (let i=1;i<words.length;i++) {
      const word = words[i]
      if (rx.streamArgument.test(word)) {
        if (!/^[+-]?\d+[kMG]?$/.test(words[++i] ?? "")) return false
      } else if (!rx.streamOptions.test(word)) {
        const path = word.replace(/^['"]|['"]$/g,"")
        if (!/^[\p{L}\p{N}_. /@+-]+$/u.test(path) || path.startsWith("-") ||
            rx.protectedPath.test(path) ||
            (!inside(root,path) && !tmpFile(policy,role,path) && !assignedFile(policy,role,root,path))) return false
      }
    }
    return true
  }
  if (/^(?:grep|rg) /.test(stage)) return searchStage(policy,role,root,stage)
  const read = rx.sedRead.exec(stage)
  if (read) {
    const file = read[1] ?? read[2]
    if (file.startsWith("-") || rx.protectedPath.test(file)) return false
    return (!file.split("/").includes("..") && inside(root,file)) || tmpFile(policy,role,file) || assignedFile(policy,role,root,file)
  }
  return inspectionCommand(stage,root)
}

export function gitConfigured(cmd: string) {
  if (!inspectionGrant(cmd)) return
  const m = rx.gitConfig.exec(cmd)
  return m ? "git "+m[1] : undefined
}

export function gitDirectory(policy:Policy, role:string, root:string, cmd:string) {
  if (!inspectionGrant(cmd)) return
  const match = /^git -C (?:'([\w./ -]+)'|([\w./-]+)) ([a-z][a-z-]*(?: .*)?)$/.exec(cmd)
  if (!match) return
  const path = match[1] ?? match[2]
  if (protectedOperand(path)) return
  try {
    const dir = realpathSync.native(path.startsWith("/") ? path : `${root}/${path}`)
    if (dir !== resolve(root,path)) return
    const main = projectRoot(root)
    if (projectRoot(dir) !== main) {
      if (!hasAccess("sibling",role) || dirname(dir) !== dirname(main) || !existsSync(join(dir,".git")) ||
          !rx.sibling.test(match[3])) return
      // Only a sibling checkout, with a second check of the actual subcommand.
      if (execFileSync("git",["-C",dir,"rev-parse","--show-toplevel"],
          {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).trimEnd() !== dir ||
          !diagnosticStage(policy,role,"git "+match[3],dir)) return
      return {dir,command:"git "+match[3]}
    }
    const tree = execFileSync("git",["-C",dir,"rev-parse","--show-toplevel"],
      {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).trimEnd()
    if (protectedInvocation("git "+match[3],dir,tree)) return
    if (tree !== root) {
      const branches = policy.profiles.filter(p => p.roles.includes(role)).flatMap(p=>p.readBranches ?? [])
      const records = execFileSync("git",["-C",root,"worktree","list","--porcelain","-z"],
        {encoding:"utf8",timeout:3000}).split("\0\0")
      if (!records.some(r => r.startsWith(`worktree ${tree}\0`) && !r.includes("\0prunable") &&
           (hasAccess("worktree",role) || (hasAccess("reviewTree",role) &&
              rx.review.test(match[3]) &&
             diagnosticStage(policy,role,"git "+match[3],dir)) ||
             branches.some(b=>r.split("\0").includes(`branch refs/heads/${b}`))))) return
    }
    return {dir,command:"git "+match[3]}
  } catch { return }
}

export function inspectionCommand(raw: string, root: string): boolean {
  if (!inspectionGrant(raw)) return false
  if (rx.special.test(raw)) return false
  if (rx.diagnosticOnly.test(raw)) return false
  if (/^timeout\b/.test(raw)) return false // evaluated only after unwrapping
  if (rx.unsafeInspection.test(raw) || secretArgument(raw)) return false
  let cmd = gitConfigured(raw) ?? raw
  if (cmd.startsWith("git -c ")) return false
  const at = /^git -C ([\w./-]+) (.+)$/.exec(raw)
  if (at) {
    if (protectedOperand(at[1]) || !inside(root, at[1])) return false
    cmd = "git " + at[2]
  }
  if (cmd !== raw && !inspectionGrant(cmd)) return false
  if (rx.gitReview.test(cmd)) return gitReview(cmd)
  if (/^git ls-remote(?: |$)/.test(cmd)) {
    const m = rx.lsRemote.exec(cmd)
    if (!m) return false
    try {
      const remotes = execFileSync("git",["-C",root,"remote"],{encoding:"utf8",timeout:3000}).split("\n")
      if (m[1]) return remotes.includes(m[1])
      // Git resolves the implicit remote locally; --get-url never contacts it.
      const url = (...args:string[]) => execFileSync("git",["-C",root,"ls-remote","--get-url",...args],
        {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).trimEnd()
      const implicit = url()
      return !!implicit && remotes.some(name => name && url(name) === implicit)
    } catch { return false }
  }
  if (/[|~]|\.\./.test(cmd)) return false
  if (/^date(?: |$)/.test(cmd)) return rx.date.test(cmd)
  if (cmd.startsWith("sed ")) {
    const m = rx.sedRead.exec(cmd)
    const path = m?.[1] ?? m?.[2]
    return !!path && !path.startsWith("-") && !protectedOperand(path) && inside(root,path)
  }
  if (!/^[\w./:@= +,[\]-]+$/.test(cmd)) return false
  if (cmd.split(" ").slice(1).some(protectedOperand)) return false
  if (cmd.startsWith("[ ")) return rx.test.test(cmd)
  if (/^git (branch|tag) /.test(cmd))
    return rx.refs.test(cmd)
  if (/^git /.test(cmd))
    return (legacy.checks.includes(cmd) || rx.gitGeneric.test(cmd)) &&
      cmd.split(" ").slice(2).every(word => rx.gitArgument.test(word))
  if (/^(gh|docker) /.test(cmd))
    return cmd.split(" ").slice(2).every(word => rx.serviceArgument.test(word))
  return cmd.split(" ").slice(1).every(word => {
    if (word.startsWith("-")) return rx.inspectionOption.test(word)
    if (existsSync(resolve(root,word))) return inside(root,word)
    return /^[\w.-]+$/.test(word)
  })
}

export function roleRules(policy: Policy, id: string, root: string): Rule[] {
  const rules: Rule[] = []
  const allow = (action: string, resource: string) => rules.push({action,resource,effect:"allow"})
  rules.push({...legacy.fallback})
  for (const cmd of baseShell) allow("shell",cmd)
  for (const cmd of routineShell(hasAccess("routineWrites",id))) allow("shell",cmd)
  for (const action of legacy.commonActions) allow(action,"*")
  if (writers.has(id)) for (const rule of legacy.writerRules) rules.push({...rule})
  if (id === legacy.owner) {
    for (const cmd of legacy.ownerShell) allow("shell",cmd)
    for (const action of legacy.ownerActions) allow(action,"*")
  }
  for (const cmd of inspection) {
    allow("shell",cmd.replace(/ \*$/, ""))
    if (cmd.endsWith(" *")) allow("shell",cmd)
  }
  // Only for the current Location. A sibling is reached by moving to its Location.
  for (const cmd of inspection.filter(s => s.startsWith("git ") && !s.startsWith("git -"))) {
    for (const dir of [root,"."]) {
      const wrapped = `git -C ${dir} ${cmd.slice(4)}`
      if (inspectionGrant(wrapped)) allow("shell",wrapped)
    }
  }
  for (const p of policy.profiles.filter(p => p.roles.includes(id))) {
    if (daytime("ownerShell",false) && hasAccess("ownerShell",id))
      for (const cmd of p.ownerShell ?? []) allow("shell",cmd)
    if (p.chmod && hasAccess("chmod",id)) allow("shell",legacy.chmod)
    if (p.checkArgs && p.checks?.includes(legacy.launcher)) allow("shell",`${legacy.launcher} *`)
    for (const op of p.docker ?? []) if (legacy.dockerRead.includes(op) || hasAccess("dockerWrite",id)) allow("shell",`docker ${op} *`)
    for (const name of p.skills ?? []) allow("skill",name)
    for (const name of p.tools ?? []) allow(name,"*")
    for (const cmd of p.checks ?? []) allow("shell",cmd)
  }
  if (readers.has(id)) for (const rule of legacy.readerRules) rules.push({...rule})
  return rules
}

function profileCheck(p: Profile, command: string) {
  return p.checks?.includes(command) || (p.checkArgs && p.checks?.includes(legacy.launcher) &&
    command.startsWith(legacy.launcher) && /^(?: +[\w./:@=,+-]+)+$/.test(command.slice(legacy.launcher.length)) &&
    !/(?:^|[ =])\/|(?:^|[ =/])\.\.(?:\/| |$)/.test(command))
}

function launcherMatches(policy: Policy, executable:string, root:string, cwd:string) {
  const expected = policy.launchers?.[executable]
  if (!expected) return false
  const actual = digest(cwd,executable)
  if (actual !== expected) {
    if (!actual || executable !== legacy.launcher || actual !== policy.worktreeCheckSha256) return false
    const main = projectRoot(root)
    return projectRoot(cwd) === main && pinnedWorktreeCheck(main,cwd,executable,actual)
  }
  if (cwd === root) return true
  try {
    const records = execFileSync("git",["-C",root,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).split("\0\0")
    return projectRoot(cwd) === projectRoot(root) &&
      records.some(record => record.startsWith(`worktree ${cwd}\0`) && !record.includes("\0prunable"))
  } catch { return false }
}

export function checkCommand(policy: Policy, role: string, command: string, root: string, cwd = root) {
  if (!policy.profiles.some(p => p.roles.includes(role) && profileCheck(p,command))) return false
  const executable = command.split(" ")[0]
  if (!executable.startsWith("./")) return cwd === root
  return launcherMatches(policy,executable,root,cwd)
}

// OpenCode can split compound commands into multiple permission resources.
// Check the original invocation too: a previous `cd` changes the executable.
export function verifyInvocation(policy: Policy, command: string, root: string, cwd: string) {
  if (policy.profiles.some(p => p.chmod) && /(?:^|[;&|])\s*chmod\s/.test(command) &&
      !projectChmod(root,command,cwd))
    throw new Error("muagba: запускайте chmod отдельно для обычных файлов и каталогов зарегистрированного дерева проекта")
  if (cwd !== root && policy.profiles.some(p => p.readBranches?.length) &&
      rx.relativeRead.test(command))
    throw new Error("muagba: для чтения соседнего дерева используйте путь от корня Location")
  for (const executable of Object.keys(policy.launchers ?? {})) {
    if (!command.includes(executable)) continue
    if (!policy.profiles.some(p => profileCheck(p,command)))
      throw new Error("muagba: запускайте проверку отдельно, с разрешёнными аргументами")
    if (!launcherMatches(policy,executable,root,cwd))
      throw new Error("muagba: сверьте корень зарегистрированного дерева и содержимое запускателя с эталоном владельца")
  }
}

export function mergeRules(policy: Policy, role: string, root: string, existing: Rule[] = []) {
  // Only replace the initial built-in fallback. Keep all exceptions in order.
  const offset = fallbackOffset(existing)
  return [...existing.slice(0,offset), ...roleRules(policy,role,root), ...existing.slice(offset)]
}

export function inheritsToolFallback(policy: Policy, role: string, root: string, action: string,
    agent: Rule[], session: Rule[]) {
  const generated = roleRules(policy, role, root)
  const offset = fallbackOffset(agent)
  const ownsFallback = generated.every(({action, resource, effect}, index) => {
    const actual = agent[offset + index]
    return actual?.action === action && actual.resource === resource && actual.effect === effect
  })
  // Only supersede MUAGBA's own catch-all. Treat any later rule for the
  // action as intentional, even when its resource is more specific.
  const mayApply = (rule: Rule) => /[?\[\]]/.test(rule.action) || ruleMatches(rule.action, action)
  return ownsFallback && !agent.slice(offset + 1).some(mayApply) && !session.some(mayApply)
}

// Only the extra shell heuristic can be advisory. OpenCode and the project's
// branch policy own their respective decisions.
export function shellRecheck(policy:Policy | undefined, night:boolean, initial:string, current:string,
                             reason:string, record:(reason:string)=>void) {
  if (current === "deny" || initial === "deny") return "deny"
  if (!daytime("audit",night) || !policy?.auditShellRechecks || initial !== "allow" || current !== "allow") return "ask"
  record(reason)
  return "allow"
}

// Return the unwrapped command for a second rules check, never for execution.
export function projectPython(policy:Policy, role:string, command:string, main:string, cwd:string) {
  const review = hasAccess("unitOnly",role)
  if ((!hasAccess("python",role) && !review) || /[\r\n\0]/.test(command)) return
  const m = rx.python.exec(command)
  if (!m) return
  const [,source,flag,inner] = m
  const unit = rx.unittest.exec(inner)
  if (review && !unit) return
  const inline = rx.inline.test(inner)
  if (!source && !(flag && unit)) return
  const roots = policy.profiles.filter(p => p.roles.includes(role) &&
    (unit ? !flag || p.unittestFlags?.includes(flag) : inline && !flag && p.inheritPython))
    .flatMap(p => p.unittestRoots ?? [])
  if (!roots.length || (source && (!roots.includes(source) || rx.protectedPath.test(source)))) return
  try {
    if (realpathSync.native(cwd) !== cwd || projectRoot(cwd) !== main) return
    const root = source ? join(cwd,source) : cwd
    if (realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) return
    const records = execFileSync("git",["-C",main,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).split("\0\0")
    const record = records.find(r => {
      if (r.includes("\0prunable")) return false
      const checkout = r.split("\0",1)[0].slice("worktree ".length)
      return source ? checkout === cwd : roots.some(dir => join(checkout,dir) === cwd &&
        realpathSync.native(checkout) === checkout)
    })
    if (!record) return
    const checkout = record.split("\0",1)[0].slice("worktree ".length)
    if (rx.protectedPath.test(relative(checkout,root))) return
    for (const target of unit?.[1].split(" ") ?? []) {
      const module = rx.testModule.exec(target)
      if (!module) return
      const file = join(root,module[1].replaceAll(".","/")+".py")
      if (rx.protectedPath.test(relative(checkout,file)) || rx.protectedPath.test(relative(root,file)) ||
          realpathSync.native(file) !== file || !lstatSync(file).isFile()) return
    }
    return inner
  } catch { return }
}

export function ownerAllows(policy:Policy, role:string, cmd:string, night:boolean) {
  return daytime("ownerShell",night) && hasAccess("ownerShell",role) && policy.profiles.some(p=>p.roles.includes(role) &&
    p.ownerShell?.some(pattern=>matches(pattern,cmd)))
}

// Quote removal must not erase part of a path or flag. Only accept whole
// literal words here; leave shell concatenation and escapes for approval.
function daytimeRg(cmd:string, root:string) {
  if (rx.unsafeRgOption.test(cmd.replace(/'[^']*'|"[^"$`\\]*"/g,""))) return false
  const word = /[ \t]+(?:'([^']*)'|"([^"$`\\]*)"|([^ \t'"]+))(?=[ \t]|$)/y
  for (let offset=2; offset<cmd.length;) {
    word.lastIndex = offset
    const m = word.exec(cmd)
    if (!m) return /^[ \t]+$/.test(cmd.slice(offset))
    const value = m[1] ?? m[2] ?? m[3]
    if (rx.protectedPath.test(value) || (value.startsWith("-") ? rx.unsafeRgOption.test(value) :
        protectedTarget(root,value,root))) return false
    offset = word.lastIndex
  }
  return true
}

export function needsApproval(policy: Policy, role: string, cmd: string, root: string, night: boolean, checkout = root) {
  if (isRoutineShell(cmd, hasAccess("routineWrites",role)))
    return !daytime("routine",night) && !diagnosticStage(policy,role,cmd,root)
  if (baseShell.some(pattern=>matches(pattern,cmd))) return !diagnosticStage(policy,role,cmd,root,checkout)
  if (ownerAllows(policy,role,cmd,night)) return false
  if (/^git add\b/.test(cmd)) {
    if (!daytime("gitAdd",night) || !hasAccess("gitAdd",role) || !rx.gitAdd.test(cmd)) return true
    return cmd.slice(8).replace(/^-- /,"").split(" ").some(file => {
      try {
        const path = resolve(root,file)
        return file.includes("..") || file.includes("/.") || !inside(root,file) ||
          realpathSync.native(path) !== path || !lstatSync(path).isFile()
      } catch { return true }
    })
  }
  if (/^git worktree add\b/.test(cmd)) {
    if (!daytime("worktreeAdd",night) || !hasAccess("worktreeAdd",role)) return true
    const add = rx.worktreeAdd.exec(cmd)
    if (!add || rx.protectedPath.test(add[1]) || cmd.slice(17).replace("../","").includes("..")) return true
    const target = resolve(root,add[1])
    try {
      const parent = dirname(target)
      return realpathSync.native(parent) !== parent || !!lstatSync(target,{throwIfNoEntry:false})
    } catch { return true }
  }
  // OpenCode already evaluated this individual resource and the project's
  // exceptions. Don't turn its daytime rg allow back into ask for new flags,
  // path globs, brace expansion or regex syntax. Keep executable options out.
  if (daytime("rg",night) && hasAccess("rg",role) && cmd.startsWith("rg ") && inspectionGrant(cmd) &&
      !rx.unsafeRg.test(cmd) && daytimeRg(cmd,root)) return false
  const fromBase = cmd.startsWith("git -C ") || cmd.startsWith("chmod ") || dockerOps.some(op => cmd.startsWith(`docker ${op} `)) ||
    inspection.some(p => p.endsWith(" *") && matches(p,cmd))
  return (night || readers.has(role) || fromBase || cmd.startsWith("./")) &&
    !diagnosticStage(policy,role,cmd,root) && !checkCommand(policy,role,cmd,root)
}

// Saved personal approvals have no provenance in permission.evaluate.
// Outside shell, reproduce the role's exact grants; never infer trust from
// a tool name or from the incoming effect.
export function nightGrant(policy: Policy, role: string, action: string, resources: string[], root: string) {
  if (readerDenied(role,action,resources)) return false
  if (!readers.has(role) && !writers.has(role)) return false
  const grants = roleRules(policy,role,root).filter(r => r.action === action && r.effect === "allow")
  return grants.some(r => r.resource === "*") ||
    (resources.length > 0 && resources.every(value => grants.some(r => r.resource === value)))
}
