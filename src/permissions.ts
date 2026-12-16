import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

export const readers = new Set(["architect", "researcher", "researcher-light", "reviewer", "reviewer-deep", "acceptance"])
export const writers = new Set(["build", "implementer", "implementer-light", "implementer-deep"])
export type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" }
type Profile = { roles: string[]; checks?: string[]; skills?: string[]; tools?: string[] }
export type Policy = { version: 1; profiles: Profile[]; launchers?: Record<string,string> }

function digest(root: string, executable: string) {
  const file = resolve(root,executable)
  try {
    if (!file.startsWith(root + "/") || realpathSync(file) !== file) return
    return createHash("sha256").update(readFileSync(file)).digest("hex")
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
  p.launchers = Object.create(null)
  for (const profile of p.profiles) {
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

export const inspection = [
  "date", "date -Is", "date +%F",
  "pwd", "id *", "whoami", "ls *", "stat *", "head *", "tail *", "wc *", "cat *", "nl *",
  "rg *", "grep *", "cut *", "sort *", "comm *", "diff *", "find *", "echo *", "sed -n *",
  "test -d *", "test -f *", "[ -d * ]", "[ -f * ]", "command -v *", "readlink *", "realpath *",
  "node --version", "npm --version", "python3 --version", "git --version",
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

// Revision syntax is not filesystem traversal. Only accept ranges between
// simple refs and explicitly enumerate read-only options, never Git globals.
function gitReview(cmd: string): boolean {
  const m = /^git (status|show|diff|log|ls-files|ls-tree)(?: (.+))?$/.exec(cmd)
  if (!m) return false
  const args = m[2] ?? ""
  const tokens = args.match(/(?:--format=)?'[^']*'|[^ ']+/g) ?? []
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
    else if (word === "-G" && m[1] === "log") {
      if (!/^'[\p{L}\p{N} .,|*_-]+'$/u.test(tokens[++i] ?? "")) return false
    } else if (word.startsWith("-")) {
      if (/^(?:--(?:branch|stat|short|cached|staged|name-only|name-status|oneline|check|porcelain(?:=v[12])?|quiet|exit-code|no-patch|no-color|graph|all|decorate|untracked-files=(?:all|normal|no)|unified=\d+)|-uno|-[sbpt]|-n\d*|-\d+|-U\d+)$/.test(word)) continue
      if (word === "--ancestry-path" && m[1] === "log") continue
      if (!/^--format=(?:fuller|short|medium|full|oneline|(?:%[HhPpsBbn]| )*|'(?:%[HhPpsBbn]| )+')$/.test(word)) return false
    } else if (!ref.test(word) && !file(word)) {
      const parts = word.split(":")
      if (m[1] !== "show" || parts.length !== 2 || !ref.test(parts[0]) || !file(parts[1])) return false
    }
  }
  return true
}

// Deliberately small grammar. Anything outside it needs a separate check profile.
export function inspectionCommand(raw: string, root: string): boolean {
  if (/[\n\r\\`$;&<>]|\.env(?!\.example(?: |$))|\.ssh|\.aws/.test(raw)) return false
  let cmd = raw
  const at = /^git -C ([\w./-]+) (.+)$/.exec(raw)
  if (at) {
    if (!inside(root, at[1])) return false
    cmd = "git " + at[2]
  }
  if (/^git (status|show|diff|log|ls-files|ls-tree)( |$)/.test(cmd)) return gitReview(cmd)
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
  for (const action of ["read","glob","grep"]) allow(action,"*")
  if (writers.has(id)) allow("edit","*")
  if (id === "build") {
    for (const action of ["question","subagent","muagba_dispatch","muagba_run","muagba_cost",
      "muagba_route","muagba_roles","muagba_check_role","muagba_models"]) allow(action,"*")
  }
  for (const cmd of inspection) {
    allow("shell",cmd.replace(/ \*$/, ""))
    if (cmd.endsWith(" *")) allow("shell",cmd)
  }
  // Only for the current Location. A sibling is reached by moving to its Location.
  for (const cmd of inspection.filter(s => s.startsWith("git "))) {
    allow("shell", `git -C ${root} ${cmd.slice(4)}`)
    allow("shell", `git -C . ${cmd.slice(4)}`)
  }
  for (const p of policy.profiles.filter(p => p.roles.includes(id))) {
    for (const name of p.skills ?? []) allow("skill",name)
    for (const name of p.tools ?? []) allow(name,"*")
    for (const cmd of p.checks ?? []) allow("shell",cmd)
  }
  if (readers.has(id)) rules.push({action:"edit",resource:"*",effect:"deny"})
  return rules
}

export function checkCommand(policy: Policy, role: string, command: string, root: string, cwd = root) {
  if (cwd !== root || !policy.profiles.some(p => p.roles.includes(role) && p.checks?.includes(command))) return false
  const executable = command.split(" ")[0]
  if (!executable.startsWith("./")) return true
  const expected = policy.launchers?.[executable]
  return !!expected && digest(root, executable) === expected
}

// OpenCode can split compound commands into multiple permission resources.
// Check the original invocation too: a previous `cd` changes the executable.
export function verifyInvocation(policy: Policy, command: string, root: string, cwd: string) {
  for (const executable of Object.keys(policy.launchers ?? {})) {
    if (!command.includes(executable)) continue
    if (cwd !== root || !policy.profiles.some(p => p.checks?.includes(command)) ||
        !policy.launchers?.[executable] || digest(root,executable) !== policy.launchers[executable])
      throw new Error("muagba: запускайте проверку отдельно из корня назначенного дерева, сверьте её содержимое")
  }
}

export function mergeRules(policy: Policy, role: string, root: string, existing: Rule[] = []) {
  // Only replace the initial built-in fallback. Keep all exceptions in order.
  const first = existing[0]
  const offset = first?.action === "*" && first.resource === "*" && first.effect === "allow" ? 1 : 0
  return [...existing.slice(0,offset), ...roleRules(policy,role,root), ...existing.slice(offset)]
}

export function needsApproval(policy: Policy, role: string, cmd: string, root: string, night: boolean) {
  const fromBase = cmd.startsWith("git -C ") ||
    inspection.some(p => p.endsWith(" *") && cmd.startsWith(p.slice(0,-1)))
  return (night || readers.has(role) || fromBase || cmd.startsWith("./")) &&
    !inspectionCommand(cmd,root) && !checkCommand(policy,role,cmd,root)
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
