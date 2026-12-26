import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { homedir } from "node:os"
import { ruleMatches } from "./night.ts"
import { isRoutineShell, routineShell } from "./routine-shell.ts"

export const readers = new Set(["architect", "researcher", "researcher-light", "reviewer", "reviewer-deep", "acceptance"])
export const writers = new Set(["build", "implementer", "implementer-light", "implementer-deep"])
export type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" }
type Profile = {
  unittestRoots?: string[]
  inheritPython?: boolean
  unittestFlags?: string[]
  ownerShell?: string[]
  roles: string[]; checks?: string[]; skills?: string[]; tools?: string[]
  docker?: string[]; readBranches?: string[]; chmod?: boolean; checkArgs?: boolean; tmpFiles?: boolean
}
export type Policy = { version: 1; profiles: Profile[]; launchers?: Record<string,string>; auditShellRechecks?: boolean }

function digest(root: string, executable: string): string | undefined {
  const file = resolve(root,executable)
  try {
    if (!file.startsWith(root + "/") || realpathSync(file) !== file) return
    const bytes = readFileSync(file)
    const hash = createHash("sha256").update(bytes)
    if (executable === "./.opencode/check.sh" && bytes.includes(".claude/check.sh")) {
      const delegated = digest(root,"./.claude/check.sh")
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
        profile.docker.some((op: string) => !["logs","exec"].includes(op))))
      throw new Error("docker: expected logs or exec")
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
      } else if (!["node --version","python3 --version","git --version","npm --version"].includes(cmd)) {
        throw new Error("checks: use a project launcher starting with ./")
      }
    }
  }
  return p
}

export const baseShell = ["docker *","ruff *","python3 *","uv *","sed *","head *","tail *"]
export const inspection = [
  "date *", "timeout *", "git -c *", "git -C *", "git ls-remote *", "set -o pipefail", "setopt pipefail",
  "docker image inspect *", "uv *", "PYTHONDONTWRITEBYTECODE=1 uv run *", "printenv *", "gh run watch *",
  "free *", "vmstat *", "swapon --show", "zramctl", "ps -eo *", "pstree -p *", "systemd-cgtop -b *",
  "env PYTHONDONTWRITEBYTECODE=1 *", "env PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 *",
  "git merge-tree --write-tree --name-only *", "git branch -a", "git branch -r", "git tag -l *",
  "uniq *", "set -o noclobber", "umask 077",
  "pwd", "id *", "whoami", "ls *", "stat *", "head *", "tail *", "wc *", "cat *", "nl *",
  "rg *", "grep *", "cut *", "sort *", "comm *", "diff *", "find *", "echo *", "sed -n *",
  "test -d *", "test -f *", "[ -d * ]", "[ -f * ]", "command -v *", "readlink *", "realpath *",
  "node --version", "npm --version", "python3 --version", "git --version", "opencode *", "which *",
  ...["status", "diff", "show", "log", "rev-parse", "rev-list", "ls-files", "ls-tree", "grep",
      "merge-base", "cat-file -t", "blame", "worktree list", "branch --list", "branch --contains",
      "branch -a --contains", "tag --list"].map(s => `git ${s} *`),
  "git branch --show-current", "gh release view *", "gh release list *", "gh run view *",
  "gh pr view *", "gh pr list *", "gh pr diff *", "gh pr checks *", "gh run list *",
  ...["ps","images","image ls","network ls","volume ls","version","compose images","compose ps",
      "compose version"].map(s => `docker ${s} *`),
  "docker compose config --services", "docker compose config --images", "docker compose run --help",
]

function matches(pattern: string, value: string) {
  return pattern.endsWith(" *")
    ? value === pattern.slice(0,-2) || value.startsWith(pattern.slice(0,-1))
    : value === pattern
}

function inside(root: string, path: string) {
  try {
    const target = realpathSync(resolve(root, path))
    return target === root || target.startsWith(root + "/")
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
  const match = /^chmod +(?:-[Rvcf]+ +)*(?:-- +)?(?:[0-7]{3,4}|[ugoa]*[+=-][rwxXstugo]+(?:,[ugoa]*[+=-][rwxXstugo]+)*)(?: +--)? +(.+)$/.exec(command)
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
      if (path.startsWith("-") || path.split("/").includes(".git")) return false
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
  const m = /^git (status|show|diff|log|ls-files|ls-tree)(?: (.+))?$/.exec(cmd)
  if (!m) return false
  const args = m[2] ?? ""
  const tree = m[1] === "ls-tree"
  const tokens = args.match(tree ? /(?:--format=)?(?:'[^']*'|"[^"]*")|[^ '"]+/g :
    /(?:--format=)?'[^']*'|[^ ']+/g) ?? []
  if (tokens.join(" ") !== args) return false
  const ref = /^(?:[\w][\w/-]*(?:\.[\w/-]+)*(?:\^\d*|~\d+)*)(?:\.\.\.?[\w][\w/-]*(?:\.[\w/-]+)*(?:\^\d*|~\d+)*)?$/
  const file = (s: string) => /^(?:\.|[\w.][\w./-]*)$/.test(s) && !s.includes("..")
  let paths = false
  for (let i=0; i<tokens.length; i++) {
    const word = tokens[i]
    if (paths) {
      if (!file(word)) return false
    } else if (word === "--") paths = true
    else if (m[1] === "ls-files" && /^'[\w*./-]+'$/.test(word) && !word.includes("..") &&
        !word.startsWith("'-") && !word.startsWith("'/")) continue
    else if ((word === "-G" || word === "-S") && m[1] === "log") {
      if (!/^'[\p{L}\p{N} .,|*_-]+'$/u.test(tokens[++i] ?? "")) return false
    } else if (word.startsWith("-")) {
      if (tree) {
        // ls-tree only inspects an object. Accept its documented traversal and
        // formatting switches, including short flag bundles and literal formats.
        if (/^(?:-[drtlz]+|--(?:long|name-only|name-status|object-only|(?:no-)?full-(?:name|tree)|no-abbrev|abbrev(?:=\d+)?))$/.test(word))
          continue
        const format = word === "--format" ? tokens[++i] :
          word.startsWith("--format=") ? word.slice("--format=".length) : undefined
        if (format && /^(?:'[^']*'|"[^"]*"|[\w%:,.@/-]+)$/.test(format)) continue
        return false
      }
      if (m[1] === "status" && /^(?:-[sbvzu]+(?:no|normal|all)?|--(?:ignored(?:=matching|=traditional|=no)?|ahead-behind|no-ahead-behind|show-stash|no-renames|renames|verbose|long|null|untracked-files|ignore-submodules(?:=all|=none|=dirty|=untracked)?))$/.test(word)) continue
      if (/^(?:--(?:branch|stat|short|cached|staged|name-only|name-status|oneline|check|porcelain(?:=v[12])?|quiet|exit-code|no-patch|no-color|graph|all|decorate|untracked-files=(?:all|normal|no)|unified=\d+)|-uno|-[sbpt]|-n\d*|-\d+|-U\d+)$/.test(word)) continue
      if (m[1] === "log" && /^(?:--(?:ancestry-path|first-parent|no-merges|merges|reverse|no-decorate|follow|author-date-order|date-order|topo-order|patch|numstat|summary|left-right|cherry-pick|max-count=\d+|skip=\d+|date=[\w-]+|since=[\w:.-]+|until=[\w:.-]+)|-[pU]\d*)$/.test(word)) continue
      if (!/^--(?:pretty|format)=(?:fuller|short|medium|full|oneline|[\w%:,.@/-]*|'[\w%:,.@ /()-]*')$/.test(word)) return false
    } else if (!ref.test(word) && !file(word)) {
      const parts = word.split(":")
      if ((!tree && m[1] !== "show") || parts.length !== 2 || !ref.test(parts[0]) || !file(parts[1])) return false
    }
  }
  return true
}

function tmpFile(policy:Policy, role:string, path:string, metadata = false) {
  if (!writers.has(role) || !path.startsWith("/tmp/") || !/^[\p{L}\p{N}_. /@+()[\]-]+$/u.test(path) ||
      /\.(?:env|ssh|aws|git)(?:[./]|$)/.test(path) ||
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
  if (role !== "build") return false
  const base = join(homedir(),".local/share/opencode")
  const file = path.replace(/^~\//,homedir()+"/")
  if (file !== base+"/log" && !(logs ? /^\/log\/[\w.-]+\.log(?:\.\d+)?$/.test(file.slice(base.length)) &&
      file.startsWith(base+"/log/") : file === base)) return false
  try { return realpathSync.native(file) === file } catch { return false }
}

function searchStage(policy: Policy, role:string, root:string, stage:string) {
  const words = stage.match(/'[^']*'|"[^"$`\\]*"|[\p{L}\p{N}_./:@+=,~-]+/gu)
  if (!words || words.join(" ") !== stage) return false
  const rg = words[0] === "rg"
  let pattern = false
  for (let i=1;i<words.length;i++) {
    const word = words[i]
    if (/^(?:-[EFivnxwlo]+|-m\d+|--max-count=\d+)$/.test(word)) continue
    if (/^(?:-[EFivnxw]*[ABC]\d+|--(?:after-context|before-context|context)=\d+)$/.test(word)) continue
    if (/^(?:-[EFivnxw]*[ABC]|--(?:after-context|before-context|context))$/.test(word)) {
      if (!/^\d+$/.test(words[++i] ?? "")) return false
      continue
    }
    if (rg && (word === "-g" || word === "--glob")) {
      if (!/^'!?[\w*.-]+'$/.test(words[++i] ?? "")) return false
      continue
    }
    const value = word.replace(/^['"]|['"]$/g,"")
    if (!value || value.startsWith("-")) return false
    if (!pattern) { pattern = true; continue }
    if (rg && !word.startsWith("'") && !word.startsWith('"') && openCodePath(role,value,true)) continue
    if (!/^[\p{L}\p{N}_. /@+()[\]-]+$/u.test(value) || /\.(?:env|ssh|aws|git)(?:[./]|$)/.test(value)) return false
    if (value.split("/").includes("..") || !inside(root,value)) {
      if (!tmpFile(policy,role,value) && !assignedFile(policy,role,root,value,rg)) return false
    }
  }
  return pattern
}

// ls -d reports the entry itself, including a Python symlink. Restrict
// brace expansion to literal venv names under registered Git roots.
function venvMetadata(root:string, stage:string) {
  const m = /^ls -(?:ld|dl|d) ([\w./{},-]+(?: [\w./{},-]+)*)$/.exec(stage)
  if (!m || !/(?:\.venv|node_modules)/.test(stage)) return false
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
        const target = resolve(root,value)
        if (!roots.some(dir=>target.startsWith(dir+"/") &&
            /^(?:[\w-]+\/)*(?:node_modules|\.venv(?:\/bin\/python[\d.]*)?)$/.test(target.slice(dir.length+1)))) return false
        let parent = dirname(target)
        while (!existsSync(parent)) parent = dirname(parent)
        return realpathSync.native(parent) === parent
      })
    })
  } catch { return false }
}

// Resource counters only, never process environments or full argv.
function counters(cmd:string) {
  if (/^(?:free(?: -[hmgkw]+)*|vmstat(?: [1-9]\d? [1-9]\d?)?|swapon --show|zramctl|pstree -p \d+)$/.test(cmd)) return true
  if (/^systemd-cgtop -b -n [1-9]\d?(?: --depth=\d+)?(?: --order=(?:memory|cpu|tasks|io))?$/.test(cmd)) return true
  const ps = /^ps -eo ([a-z=,]+)(?: --sort=-?([a-z]+))?$/.exec(cmd)
  return !!ps && [...ps[1].split(","),ps[2] ?? "pid"].every(field =>
    /^(?:pid|ppid|pgid|user|uid|stat|etimes|rss|vsz|comm|pcpu|pmem|time|nlwp)=?$/.test(field))
}

function ruffFiles(root:string, paths:string[]) {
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
      if (!/^[\w/-]+(?:\.[\w-]+)*\.pyi?$/.test(path)) return false
      try {
        const file = resolve(root,path)
        if (realpathSync.native(file) !== file || !lstatSync(file).isFile()) return false
      } catch { return false }
    }
  }
  return paths.length > 0
}

// OpenCode sends one resource per pipeline stage. Quoted pipes are data.
function diagnosticStage(policy: Policy, role: string, cmd: string, root: string): boolean {
  if (/[\n\r\0]/.test(cmd)) return false
  const stage = cmd.replace(/ +2>&1$/, "").replace(/^PYTHONDONTWRITEBYTECODE=1 (?=uv run )/,"")
  if (/^docker stats(?: |$)/.test(stage))
    return /^docker stats(?: (?:--no-stream|--no-trunc|--all|-a|--format(?: |=)(?:json|'[\w.{}% :/-]+'|"[\w.{}% :/-]+")))*(?: [\w][\w.-]*)*$/.test(stage)
  if (/^docker image ls --format '\{\{\.Repository\}\}:\{\{\.Tag\}\}' --filter 'reference=[\w./:*-]+'$/.test(stage)) return true
  if (/^(?:ruff|python3) (?:--version|--help|-V)$/.test(stage)) return true
  if (stage.startsWith("ruff ")) {
    const m = /^ruff (format|check)( --check| --fix)? (.+)$/.exec(stage)
    return !!m && (writers.has(role) || (m[1] === "format" ? m[2] === " --check" : !m[2])) &&
      ruffFiles(root,m[3].split(" "))
  }
  if (/^which(?: [a-zA-Z][\w.-]*)+$/.test(stage)) return true
  if (/^opencode(?: |$)/.test(stage)) {
    if (/^opencode (?:(?:[a-z][\w-]* )*--help|--version|service status|mcp list|agent list|models(?: [\w-]+)?)$/.test(stage)) return true
    return role === "build" && /^opencode api get \/(?:openapi\.json|api\/(?:info|agent|plugin|mcp|location|debug\/location))$/.test(stage)
  }
  if (/^git grep /.test(stage)) {
    const m = /^git grep (?:-[nliEFw]+ )*(?:[\w.]+|'(?!-)[^'\r\n]+')(?: [\w][\w./-]*)?(?: --(?: (?:[\w.][\w./-]*|'[\w][\w./*()[\]-]*'))+)?$/.test(stage)
    return m && !stage.includes("..") && !/\.(?:env|ssh|aws|git)(?:[./ ]|$)/.test(stage)
  }
  if (/^git ls-files(?: '[\w.*-]+')+$/.test(stage)) return !stage.includes("..")
  if (counters(stage)) return true
  if (/^git rev-parse (?:--verify )?'(?:HEAD|[\da-f]{7,64})\^\{(?:tree|commit|object)\}'$/.test(stage)) return true
  if (/^git merge-tree --write-tree --name-only (?:HEAD|[\da-f]{7,64}) (?:[\da-f]{7,64}|(?:feature|fix)\/[\w.-]+)$/.test(stage))
    return writers.has(role)
  if (/^git (?:branch (?:-a|-r|--list)|tag (?:-l|--list))(?: '(?!-)[\w*./-]+')*$/.test(stage)) return true
  if (/^(?:set -o noclobber|umask 077|uniq(?: -[cdu]+)?|cut -d'[^']' -f\d+(?:-\d*)?)$/.test(stage)) return true
  if (stage.startsWith("env ")) {
    const env = /^env (?:PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 )?PYTHONDONTWRITEBYTECODE=1 (python3|\/[\w./-]+\/\.venv\/bin\/python) -m pytest (.+)$/.exec(stage)
    if (!env || (env[1] !== "python3" && env[1] !== join(projectRoot(root),".venv/bin/python"))) return false
    return diagnosticStage(policy,role,"uv run --no-sync pytest "+env[2],root)
  }
  if (stage.startsWith("ls ") && venvMetadata(root,stage)) return true
  if (/^git rev-parse --(?:absolute-git-dir|git-dir|git-common-dir|show-prefix|show-superproject-working-tree)$/.test(stage)) return true
  if (/^gh run watch \d+(?: --exit-status)?(?: --interval [1-9]\d*)?$/.test(stage)) return true
  if (/^printenv(?: |$)/.test(stage))
    return /^printenv(?: (?:UV_PROJECT_ENVIRONMENT|UV_CACHE_DIR|UV_PYTHON|UV_PYTHON_INSTALL_DIR|VIRTUAL_ENV|PYTHONPATH|PYTHONHOME|PATH|HOME|PWD|SHELL|LANG|LC_ALL|TMPDIR|XDG_(?:CACHE|DATA|CONFIG)_HOME))+$/.test(stage)
  if (/^uv(?: |$)/.test(stage)) {
    if (/^uv (?:--version|version|python (?:find|list)|cache dir|pip list|pip check)$/.test(stage)) return true
    if (stage.includes(" --locked") && !writers.has(role)) return false
    const run = /^uv run (?:--(?:no-sync|locked)(?: --directory ([\w./-]+))?|--directory ([\w./-]+) --(?:no-sync|locked)) ((?:python3? (?:-B )?-m )?pytest|ruff check|mypy)(?: (.+))?$/.exec(stage)
    if (!run) return false
    const dir = run[1] ?? run[2] ?? "."
    if (dir.startsWith("-") || dir.includes("..") || !inside(root,dir)) return false
    const args = run[4]?.split(" ") ?? []
    for (let i=0;i<args.length;i++) {
      const arg = args[i]
      if (run[3] === "mypy" && /^--(?:no-incremental|show-traceback|show-error-codes|pretty|strict)$/.test(arg)) continue
      if (run[3].endsWith("pytest")) {
        if (arg === "-p" && args[i+1] === "no:cacheprovider" ||
            arg === "-c" && args[i+1] === "/dev/null" ||
            arg === "-o" && ["addopts=","addopts=''"].includes(args[i+1])) { i++; continue }
        if (arg === "--noconftest") continue
        if (writers.has(role) && /^--(?:cov=[\w.]+|cov-report=term(?:-missing)?)$/.test(arg)) continue
      }
      if (/^(?:-[qsvx]+|--(?:no-cache|no-cov|disable-warnings|collect-only|tb=[a-z]+|maxfail=\d+))$/.test(arg)) continue
      if (!/^[\w.][\w./-]*(?:::\w+)*$/.test(arg) || arg.includes("..") ||
          !inside(root,resolve(root,dir,arg.split("::")[0]))) return false
    }
    return true
  }
  const tmp = /^(?:cat (?:-- )?|docker exec (.+?) +< *)(?:'([^']+)'|([\p{L}\p{N}_./@+-]+))$/u.exec(stage)
  if (tmp && tmpFile(policy,role,tmp[2] ?? tmp[3])) {
    if (!tmp[1]) return true
    if (!/^(?:-i|--interactive) /.test(tmp[1]) || tmp[1].includes("<")) return false
    return diagnosticStage(policy,role,"docker exec "+tmp[1],root)
  }
  if (stage === "set -o pipefail" || stage === "setopt pipefail") return true
  if (/^gh (?:pr|run) (?:view(?: \d+)?|list(?: --branch [\w][\w./-]*)?(?: --limit \d+)?) --json(?: |=)[a-zA-Z]\w*(?:,[a-zA-Z]\w*)*$/.test(stage)) return true
  const list = /^ls (?:-[alhdtrS]+ )?([~\w./-]+)$/.exec(stage)
  if (list && openCodePath(role,list[1],false)) return true
  if (/^gh pr checks \d+ --watch(?: --interval [1-9]\d*)?(?: --fail-fast)?$/.test(stage)) return true
  if (/^docker image inspect [\w./:-]+ --format '\{\{(?:json )?\.Config\.(?:WorkingDir|Entrypoint|User)\}\}(?: \{\{(?:json )?\.Config\.(?:WorkingDir|Entrypoint|User)\}\})*'$/.test(stage)) return true
  if (/^gh run list --commit [\da-f]{7,64}(?: --limit \d+)?$/i.test(stage)) return true
  if (/^docker ps --format '\{\{\.(?:Names|Image|Status|ID)\}\}(?: \{\{\.(?:Names|Image|Status|ID)\}\})*'$/.test(stage)) return true
  if (stage.startsWith("stat ")) {
    const m = /^stat (?:-c '[%a-zA-Z0-9 .:_/-]+' )?(?:-- )?([\w./-]+(?: [\w./-]+)*)$/.exec(stage)
    if (!m) return false
    return m[1].split(" ").every(path => {
      if (path.startsWith("-") || /\.(?:env|ssh|aws|git)(?:[./]|$)/.test(path)) return false
      if (!path.split("/").includes("..") && inside(root,path)) return true
      if (assignedFile(policy,role,root,path,true)) return true
      return tmpFile(policy,role,path,true)
    })
  }
  if (/^date(?: |$)/.test(stage)) {
    // Plain numeric positional arguments to date can set the system clock.
    return /^date(?: +(?:-[uR]+|-I(?:s|date|hours|minutes|seconds|ns)?|--(?:utc|universal|rfc-2822|iso-8601(?:=\w+)?|rfc-3339=(?:date|seconds|ns))|(?:-d +|--date=)(?:'[\w .:+/-]+'|[\w.:@+/-]+)))*(?: +(?:'\+[^']*'|"\+[^"$`\\]*"|\+[\w%:.,+/-]+))?$/.test(stage)
  }
  if (/^(head|tail)(?: |$)/.test(stage)) {
    const words = stage.match(/'[^']+'|"[^"$`\\]+"|[^ ]+/g)
    if (!words || words.join(" ") !== stage) return false
    for (let i=1;i<words.length;i++) {
      const word = words[i]
      if (/^(?:-[nc]|--(?:lines|bytes))$/.test(word)) {
        if (!/^[+-]?\d+[kMG]?$/.test(words[++i] ?? "")) return false
      } else if (!/^(?:-|--|-[fqvF]+|-(?:[nc])?[+-]?\d+[kMG]?|--(?:lines|bytes)=[+-]?\d+[kMG]?|--(?:follow|quiet|verbose))$/.test(word)) {
        const path = word.replace(/^['"]|['"]$/g,"")
        if (!/^[\p{L}\p{N}_. /@+-]+$/u.test(path) || path.startsWith("-") ||
            /\.(?:env|ssh|aws|git)(?:[./]|$)/.test(path) ||
            (!inside(root,path) && !tmpFile(policy,role,path) && !assignedFile(policy,role,root,path))) return false
      }
    }
    return true
  }
  if (stage.startsWith("chmod ")) return writers.has(role) &&
    policy.profiles.some(p => p.roles.includes(role) && p.chmod) && projectChmod(root,stage,root)
  const docker = /^docker (logs|exec) (.+)$/.exec(stage.trimEnd())
  if (docker) {
    if (docker[1] === "exec" && !writers.has(role)) return false
    return policy.profiles.some(p => p.roles.includes(role) && p.docker?.includes(docker[1])) &&
      /^(?:[\w./:@%+=,-]+|'[^']*'|"[^"$`\\]*")(?: +(?:[\w./:@%+=,-]+|'[^']*'|"[^"$`\\]*"))*$/.test(docker[2])
  }
  if (/^(?:grep|rg) /.test(stage)) return searchStage(policy,role,root,stage)
  if (/^cut -[cb]\d+(?:-\d*)?$/.test(stage)) return true
  if (/^gh run view (?:\d+ --log-failed|--log-failed \d+)(?: --attempt [1-9]\d*)?$/.test(stage)) return true
  if (/^sed -n (?:-e )?(?:'\d+(?:,\d+)?p(?:; *\d+(?:,\d+)?p)*'|\d+(?:,\d+)?p)(?: -)?$/.test(stage)) return true
  const read = /^sed -n (?:-e )?(?:'\d+(?:,\d+)?p(?:; *\d+(?:,\d+)?p)*'|\d+(?:,\d+)?p) (?:-- )?(?:'([\w./()[\]-]+)'|([\w./-]+))$/.exec(stage)
  if (read) {
    const file = read[1] ?? read[2]
    if (file.startsWith("-") || /\.(?:env|ssh|aws|git)(?:[./]|$)/.test(file)) return false
    return (!file.split("/").includes("..") && inside(root,file)) || tmpFile(policy,role,file) || assignedFile(policy,role,root,file)
  }
  return inspectionCommand(stage,root)
}

export function gitConfigured(cmd: string) {
  const m = /^git (?:-c +(?:(?:core\.quotepath|color\.ui|log\.showSignature|diff\.renames|status\.showUntrackedFiles|advice\.[a-z]+|fetch\.writeCommitGraph)=(?:true|false|auto|always|never|no|normal|all|0|1)|protocol\.version=[012]|core\.pager=cat|pager\.(?:log|show|diff|status)=false) +)+([a-z][a-z-]*(?: .*)?)$/i.exec(cmd)
  return m ? "git "+m[1] : undefined
}

export function gitDirectory(policy:Policy, role:string, root:string, cmd:string) {
  const match = /^git -C (?:'([\w./ -]+)'|([\w./-]+)) ([a-z][a-z-]*(?: .*)?)$/.exec(cmd)
  if (!match) return
  const path = match[1] ?? match[2]
  try {
    const dir = realpathSync.native(path.startsWith("/") ? path : `${root}/${path}`)
    if (dir !== resolve(root,path)) return
    const main = projectRoot(root)
    if (projectRoot(dir) !== main) {
      if (role !== "build" || dirname(dir) !== dirname(main) || !existsSync(join(dir,".git")) ||
          !/^(?:worktree list(?: --porcelain)?|status(?: -sb| --short(?: --branch)?)?|diff (?:--stat|--check|[\w-]+(?:\/[\w-]+)*\.[\w-]+)|(?:grep|ls-files|tag --list|ls-remote) .+)$/.test(match[3])) return
      // Only a sibling checkout, with a second check of the actual subcommand.
      if (execFileSync("git",["-C",dir,"rev-parse","--show-toplevel"],
          {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).trimEnd() !== dir ||
          !diagnosticStage(policy,role,"git "+match[3],dir)) return
      return {dir,command:"git "+match[3]}
    }
    const tree = execFileSync("git",["-C",dir,"rev-parse","--show-toplevel"],
      {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).trimEnd()
    if (tree !== root) {
      const branches = policy.profiles.filter(p => p.roles.includes(role)).flatMap(p=>p.readBranches ?? [])
      const records = execFileSync("git",["-C",root,"worktree","list","--porcelain","-z"],
        {encoding:"utf8",timeout:3000}).split("\0\0")
      if (!records.some(r => r.startsWith(`worktree ${tree}\0`) && !r.includes("\0prunable") &&
           (role === "build" || (/^reviewer(?:-deep)?$/.test(role) &&
              /^(?:show|diff|log|status|grep|ls-files|ls-tree|rev-parse)(?: |$)/.test(match[3]) &&
             diagnosticStage(policy,role,"git "+match[3],dir)) ||
             branches.some(b=>r.split("\0").includes(`branch refs/heads/${b}`))))) return
    }
    return {dir,command:"git "+match[3]}
  } catch { return }
}

export function inspectionCommand(raw: string, root: string): boolean {
  if (/^(?:opencode|which|git grep)\b/.test(raw)) return false
  if (/^(?:uv|env|printenv|docker image inspect|git merge-tree|free|vmstat|ps|pstree|systemd-cgtop|uniq)\b/.test(raw)) return false
  if (/^timeout\b/.test(raw)) return false // evaluated only after unwrapping
  if (/[\n\r\\`$;&<>]|\.env(?!\.example(?: |$))|\.ssh|\.aws/.test(raw)) return false
  let cmd = gitConfigured(raw) ?? raw
  if (cmd.startsWith("git -c ")) return false
  const at = /^git -C ([\w./-]+) (.+)$/.exec(raw)
  if (at) {
    if (!inside(root, at[1])) return false
    cmd = "git " + at[2]
  }
  if (/^git (status|show|diff|log|ls-files|ls-tree)( |$)/.test(cmd)) return gitReview(cmd)
  if (/^git ls-remote(?: |$)/.test(cmd)) {
    const m = /^git ls-remote(?: (?:--(?:heads|branches|tags|refs|quiet|exit-code|symref|sort=-?[\w:.-]+)|-[htq]+))*(?: ([\w][\w.-]*)(?: (?:[\w][\w./-]*|'[\w./*-]+'))*)?$/.exec(cmd)
    if (!m) return false
    try {
      const remotes = execFileSync("git",["-C",root,"remote"],{encoding:"utf8",timeout:3000}).split("\n")
      return remotes.includes(m[1] ?? "origin")
    } catch { return false }
  }
  if (/[|~]|\.\./.test(cmd)) return false
  if (["date","date -Is","date +%F"].includes(cmd)) return true
  if (cmd.startsWith("sed ")) {
    const m = /^sed -n (['"]?)\d+(?:,\d+)?p\1 ([\w./-]+)$/.exec(cmd)
    return !!m && !m[2].startsWith("-") && inside(root,m[2])
  }
  if (!/^[\w./:@= +,[\]-]+$/.test(cmd) || !inspection.some(p => matches(p,cmd))) return false
  if (cmd.startsWith("[ ")) return /^\[ -[df] [\w./-]+ \]$/.test(cmd)
  if (/^git (branch|tag) /.test(cmd))
    return /^git (?:branch --show-current|(?:branch|tag) --list(?: [\w][\w./-]*)?|branch (?:-a )?--contains [\w./]+)$/.test(cmd)
  if (/^git /.test(cmd))
    return cmd.split(" ").slice(2).every(word => /^(?:--|--(?:stat|short|cached|staged|name-only|name-status|oneline|check|porcelain|show-toplevel|abbrev-ref|verify|quiet|no-patch|no-color|is-ancestor|graph|all)|-[sbpt]|-n\d*|-\d+|[\w.][\w./-]*)$/.test(word))
  if (/^(gh|docker) /.test(cmd))
    return cmd.split(" ").slice(2).every(word => /^(?:--(?:limit|json|services|images|help|all)|-a|[\w.][\w.-]*)$/.test(word))
  return cmd.split(" ").slice(1).every(word => {
    if (word.startsWith("-")) return /^(?:-[nulgahdr]+|-\d+|-name|-type|-maxdepth|-print|-v)$/.test(word)
    if (existsSync(resolve(root,word))) return inside(root,word)
    return /^[\w.-]+$/.test(word)
  })
}

export function roleRules(policy: Policy, id: string, root: string): Rule[] {
  const rules: Rule[] = []
  const allow = (action: string, resource: string) => rules.push({action,resource,effect:"allow"})
  rules.push({action:"*",resource:"*",effect:"ask"})
  for (const cmd of baseShell) allow("shell",cmd)
  for (const cmd of routineShell(writers.has(id))) allow("shell",cmd)
  for (const action of ["read","glob","grep"]) allow(action,"*")
  if (writers.has(id)) allow("edit","*")
  if (id === "build") {
    allow("shell","git worktree add *")
    allow("shell","git add *")
    for (const action of ["question","subagent","muagba_dispatch","muagba_run","muagba_cost",
      "muagba_route","muagba_routing","muagba_roles","muagba_check_role","muagba_models"]) allow(action,"*")
  }
  for (const cmd of inspection) {
    allow("shell",cmd.replace(/ \*$/, ""))
    if (cmd.endsWith(" *")) allow("shell",cmd)
  }
  // Only for the current Location. A sibling is reached by moving to its Location.
  for (const cmd of inspection.filter(s => s.startsWith("git ") && !s.startsWith("git -"))) {
    allow("shell", `git -C ${root} ${cmd.slice(4)}`)
    allow("shell", `git -C . ${cmd.slice(4)}`)
  }
  for (const p of policy.profiles.filter(p => p.roles.includes(id))) {
    if (id === "build") for (const cmd of p.ownerShell ?? []) allow("shell",cmd)
    if (p.chmod && writers.has(id)) allow("shell","chmod *")
    if (p.checkArgs && p.checks?.includes("./.opencode/check.sh")) allow("shell","./.opencode/check.sh *")
    for (const op of p.docker ?? []) if (op === "logs" || writers.has(id)) allow("shell",`docker ${op} *`)
    for (const name of p.skills ?? []) allow("skill",name)
    for (const name of p.tools ?? []) allow(name,"*")
    for (const cmd of p.checks ?? []) allow("shell",cmd)
  }
  if (readers.has(id)) rules.push({action:"edit",resource:"*",effect:"deny"})
  return rules
}

function profileCheck(p: Profile, command: string) {
  return p.checks?.includes(command) || (p.checkArgs && p.checks?.includes("./.opencode/check.sh") &&
    /^\.\/\.opencode\/check\.sh(?: +[\w./:@=,+-]+)+$/.test(command) &&
    !/(?:^|[ =])\/|(?:^|[ =/])\.\.(?:\/| |$)/.test(command))
}

function launcherMatches(policy: Policy, executable:string, root:string, cwd:string) {
  const expected = policy.launchers?.[executable]
  if (!expected || digest(cwd,executable) !== expected) return false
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
      /(?:^|[|;&]\s*)(?:sed -n|rg) .*?\.\.\//.test(command))
    throw new Error("muagba: для чтения соседнего дерева используйте путь от корня Location")
  for (const executable of Object.keys(policy.launchers ?? {})) {
    if (!command.includes(executable)) continue
    if (!policy.profiles.some(p => profileCheck(p,command)) || !launcherMatches(policy,executable,root,cwd))
      throw new Error("muagba: запускайте проверку отдельно из корня назначенного дерева, сверьте её содержимое")
  }
}

export function mergeRules(policy: Policy, role: string, root: string, existing: Rule[] = []) {
  // Only replace the initial built-in fallback. Keep all exceptions in order.
  const first = existing[0]
  const offset = first?.action === "*" && first.resource === "*" && first.effect === "allow" ? 1 : 0
  return [...existing.slice(0,offset), ...roleRules(policy,role,root), ...existing.slice(offset)]
}

export function inheritsToolFallback(policy: Policy, role: string, root: string, action: string,
    agent: Rule[], session: Rule[]) {
  const generated = roleRules(policy, role, root)
  const offset = agent[0]?.action === "*" && agent[0].resource === "*" && agent[0].effect === "allow" ? 1 : 0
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
  if (night || !policy?.auditShellRechecks || initial !== "allow" || current !== "allow") return "ask"
  record(reason)
  return "allow"
}

// Return the unwrapped command for a second rules check, never for execution.
export function projectPython(policy:Policy, role:string, command:string, main:string, cwd:string) {
  const review = role === "reviewer" || role === "reviewer-deep"
  if ((!writers.has(role) && !review) || /[\r\n\0]/.test(command)) return
  const m = /^(?:PYTHONDONTWRITEBYTECODE=1 )?(?:PYTHONPATH=([\w/-]+) )?(?:([A-Z][A-Z0-9_]*_TESTS=1) )?(python3? .+)$/.exec(command)
  if (!m) return
  const [,source,flag,inner] = m
  const unit = /^python3? -m unittest (?:-[qv] )?([\w.]+(?: [\w.]+)*)(?: -[qv])?$/.exec(inner)
  if (review && !unit) return
  const inline = /^python3? -c '[^']+'$/.test(inner)
  if (!source && !(flag && unit)) return
  const roots = policy.profiles.filter(p => p.roles.includes(role) &&
    (unit ? !flag || p.unittestFlags?.includes(flag) : inline && !flag && p.inheritPython))
    .flatMap(p => p.unittestRoots ?? [])
  if (!roots.length || (source && !roots.includes(source))) return
  try {
    if (realpathSync.native(cwd) !== cwd || projectRoot(cwd) !== main) return
    const root = source ? join(cwd,source) : cwd
    if (realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) return
    const records = execFileSync("git",["-C",main,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).split("\0\0")
    if (!records.some(r => {
      if (r.includes("\0prunable")) return false
      const checkout = r.split("\0",1)[0].slice("worktree ".length)
      return source ? checkout === cwd : roots.some(dir => join(checkout,dir) === cwd &&
        realpathSync.native(checkout) === checkout)
    })) return
    for (const target of unit?.[1].split(" ") ?? []) {
      const module = /^((?:[A-Za-z_]\w*\.)*?test_\w+)(?:\.[A-Za-z_]\w*){0,2}$/.exec(target)
      if (!module) return
      const file = join(root,module[1].replaceAll(".","/")+".py")
      if (realpathSync.native(file) !== file || !lstatSync(file).isFile()) return
    }
    return inner
  } catch { return }
}

export function ownerAllows(policy:Policy, role:string, cmd:string, night:boolean) {
  return !night && role === "build" && policy.profiles.some(p=>p.roles.includes(role) &&
    p.ownerShell?.some(pattern=>matches(pattern,cmd)))
}

export function needsApproval(policy: Policy, role: string, cmd: string, root: string, night: boolean) {
  if (isRoutineShell(cmd, writers.has(role))) return night && !diagnosticStage(policy,role,cmd,root)
  if (baseShell.some(pattern=>matches(pattern,cmd))) return !diagnosticStage(policy,role,cmd,root)
  if (ownerAllows(policy,role,cmd,night)) return false
  if (/^git add\b/.test(cmd)) {
    if (night || role !== "build" || !/^git add (?:-- )?[\w][\w./-]*(?: [\w][\w./-]*)*$/.test(cmd)) return true
    return cmd.slice(8).replace(/^-- /,"").split(" ").some(file => {
      try {
        const path = resolve(root,file)
        return file.includes("..") || file.includes("/.") || !inside(root,file) ||
          realpathSync.native(path) !== path || !lstatSync(path).isFile()
      } catch { return true }
    })
  }
  if (/^git worktree add\b/.test(cmd)) {
    if (night || role !== "build") return true
    const add = /^git worktree add (?:-b (?:feature|fix|docs|chore|hotfix|task)\/[\w][\w./-]* |--detach )?((?:\.\.\/|\.opencode\/worktrees\/)?[\w][\w.-]*)(?: [\w][\w./-]*)?$/.exec(cmd)
    if (!add || cmd.slice(17).replace("../","").includes("..")) return true
    const target = resolve(root,add[1])
    try {
      const parent = dirname(target)
      return realpathSync.native(parent) !== parent || !!lstatSync(target,{throwIfNoEntry:false})
    } catch { return true }
  }
  // OpenCode already evaluated this individual resource and the project's
  // exceptions. Don't turn its daytime rg allow back into ask for new flags,
  // path globs, brace expansion or regex syntax. Keep executable options out.
  if (!night && role === "build" && cmd.startsWith("rg ") &&
      !/[\n\r\0]|--pre|--hostname-bin|--search-zip|--follow|\.env\b|\.ssh\b|\.aws\b/.test(cmd)) {
    const literal = cmd.replace(/'[^']*'|"[^"$`\\]*"/g,"")
    if (!/['"$`\\;&|<>]|(?:^|\s)-[a-zA-Z]*[zL]/.test(literal)) return false
  }
  const fromBase = cmd.startsWith("git -C ") || cmd.startsWith("chmod ") || /^docker (logs|exec) /.test(cmd) ||
    inspection.some(p => p.endsWith(" *") && cmd.startsWith(p.slice(0,-1)))
  return (night || readers.has(role) || fromBase || cmd.startsWith("./")) &&
    !diagnosticStage(policy,role,cmd,root) && !checkCommand(policy,role,cmd,root)
}

// Saved personal approvals have no provenance in permission.evaluate.
// Outside shell, reproduce the role's exact grants; never infer trust from
// a tool name or from the incoming effect.
export function nightGrant(policy: Policy, role: string, action: string, resources: string[], root: string) {
  if (!readers.has(role) && !writers.has(role)) return false
  const grants = roleRules(policy,role,root).filter(r => r.action === action && r.effect === "allow")
  return grants.some(r => r.resource === "*") ||
    (resources.length > 0 && resources.every(value => grants.some(r => r.resource === value)))
}
