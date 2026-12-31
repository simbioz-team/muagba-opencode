import { rx, locationRules } from "./permissions/legacy/settings.ts"
import { execFileSync, spawn } from "node:child_process"
import { existsSync, lstatSync, realpathSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"

export type PolicyDecision = { decision: "allow" | "ask" | "deny"; reason: string }

const RANK: Record<string, number> = { allow: 0, ask: 1, deny: 2 }

// Keep the original text for both the project hook and exact night grants.
// Never execute the parts separately: the shell owns short-circuiting and pipes.
export function shellParts(command: string): string[] | null {
  const parts: string[] = []
  let start = 0, quote = ""
  if (/[\r\0]/.test(command)) return null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = ""
      else if (quote === '"' && /[$`\\!]/.test(c)) return null
      continue
    }
    if (c === "'" || c === '"') { quote = c; continue }
    // Literal filename alternatives, including nested lists, are one word.
    if (c === "{" && /[\w./-]/.test(command[i-1] ?? "")) {
      const word = command.slice(i).match(/^[\w./{},-]+/)?.[0] ?? ""
      let literal = word
      for (let depth=0; depth<8 && literal.includes("{"); depth++)
        literal = literal.replace(/\{[\w./-]+(?:,[\w./-]+)+\}/g,"x")
      if (/[{}]/.test(literal)) return null
      i += word.length-1
      continue
    }
    if (command.startsWith("2>&1",i) && /\s/.test(command[i-1]) &&
        /^(?:\s*(?:&&|\|\||[;|\n]|$))/.test(command.slice(i+4))) { i += 3; continue }
    if (/[$`\\<>#(){}!~*?[\]]/.test(c)) return null
    if (!";|&\n".includes(c)) continue
    const part = command.slice(start,i).trim()
    if (!part || (c === "&" && command[i+1] !== "&")) return null
    parts.push(part)
    if ((c === "|" || c === "&") && command[i+1] === c) i++
    start = i+1
  }
  const last = command.slice(start).trim()
  return quote || !last ? null : [...parts,last]
}

type Effect = PolicyDecision["decision"]
type Rule = {action:string; resource:string; effect:Effect}

export function timeoutCommand(cmd:string): string | undefined {
  const m = rx.timeout.exec(cmd)
  return m && !/^timeout\b/.test(m[1]) ? m[1] : undefined
}

export function shellRule(cmd:string, rules:Rule[]) {
  return rules.findLast(r => shellMatches(cmd,r))
}

export function environmentNames(command:string) {
  const names = new Set<string>()
  for (const word of command.replace(/^env +/,"").split(/ +/)) {
    const name = /^([A-Za-z_]\w{0,63})=/.exec(word)?.[1]
    if (!name || names.size >= 12) break
    names.add(name)
  }
  return [...names]
}

export function permissionMatches(pattern: string, value: string, resource = false) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g,"\\$&").replaceAll("*",".*").replaceAll("?",".")
  return new RegExp("^"+source+"$",resource ? "s" : "").test(value) || (resource && pattern === value+" *")
}

function shellMatches(cmd:string, r:Rule) {
  return permissionMatches(r.action,"shell") && permissionMatches(r.resource,cmd,true)
}

export function inheritsShell(raw:string, inner:string, rules:Rule[]) {
  if (!onlyShellFallback(raw,rules)) return false
  const rule = rules.findLast(r => shellMatches(inner,r))
  return rule?.action === "shell" && rule.effect === "allow"
}

export function fallbackOffset(rules: Rule[]) {
  const first = rules[0]
  return first?.action === "*" && first.resource === "*" && first.effect === "allow" ? 1 : 0
}

// For a literal Python command, require the initial MUAGBA fallback to be
// the last match. Consider OpenCode's single-character wildcards as well.
export function onlyShellFallback(cmd:string, rules:Rule[]) {
  const offset = fallbackOffset(rules)
  const fallback = rules[offset]
  if (fallback?.action !== "*" || fallback.resource !== "*" || fallback.effect !== "ask") return false
  return !rules.slice(offset+1).some(r => shellMatches(cmd,r))
}

// The caller must also verify the Location rules.
export function registeredPushWorktree(root:string, cwd:string) {
  if (root === cwd) return false
  const git = (dir:string, ...args:string[]) => execFileSync("git",["-C",dir,...args],{
    encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"],
  })
  try {
    if (realpathSync.native(cwd) !== cwd) return false
    const records = git(root,"worktree","list","--porcelain","-z").split("\0\0")
    if (!records.some(r => r.startsWith(`worktree ${cwd}\0`) && !r.includes("\0prunable"))) return false
    if (git(cwd,"rev-parse","--path-format=absolute","--git-common-dir").trimEnd() !== join(root,".git"))
      return false
    if (git(root,"config","--null","--list") !== git(cwd,"config","--null","--list")) return false
    const url = git(root,"remote","get-url","--push","--all",locationRules.pushRemote)
    return /^[^\r\n]+\n$/.test(url) && git(cwd,"remote","get-url","--push","--all",locationRules.pushRemote) === url
  } catch { return false }
}

// Changing workdir does not load another Location's permissions.
export function inheritedPushWorktree(root:string, cwd:string) {
  if (!cwd.startsWith(root+sep)) return false
  try {
    for (let dir = cwd; relative(root,dir); dir = dirname(dir)) {
      for (const local of [dir,join(dir,".opencode")])
        if (locationRules.configs.some(file=>lstatSync(join(local,file),{throwIfNoEntry:false}))) return false
      if (locationRules.agents.some(name=>lstatSync(join(dir,".opencode",name),{throwIfNoEntry:false}))) return false
    }
    return registeredPushWorktree(root,cwd)
  } catch { return false }
}

export function branchStage(cmd:string, branch:Effect | undefined, rules:Rule[],
                            diagnostic:boolean, coordinator:boolean, useBasePublication: boolean): Effect {
  const rule = shellRule(cmd,rules)
  if (rule?.effect === "deny" || branch === "deny") return "deny"
  if (branch === "ask") return "ask"
  if (diagnostic && rule?.effect === "allow") return "allow"
  if (!coordinator) return "ask"
  // The trusted branch hook delegates publication to build; a project
  // override still wins over the base fallback.
  const remote = rx.remote.exec(cmd)?.[1]
  if (remote && branch === "allow" && (rule?.effect === "allow" ||
      rule?.resource === remote+" *" && rule.action === "shell" ||
      useBasePublication && onlyShellFallback(cmd,rules))) {
    return "allow"
  }
  if (rule?.effect === "allow" && (rx.stageAdd.test(cmd) ||
      rx.stageCommit.test(cmd))) return "allow"
  return "ask"
}
type Options = {
  cwd: string; env?: Record<string, string | undefined>
  command?: string
  // OpenCode supplies one aggregate effect. An allow on push may discharge
  // only its own question, never an unknown neighbour's.
  local?: (command: string, branch: Effect | undefined) => Effect
}

// Запуск образца проекта. Свой минимальный spawn, а не adapter.runScript:
// модуль проверяется обычным node, который не разрешает импорт без
// расширения (OpenCode-загрузчик разрешает).
function runPolicy(script: string, input: string, cwd: string,
                   env?: Record<string, string | undefined>): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", [script], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let inputFailed = false
    child.stdin.on("error", () => { inputFailed = true })
    child.stderr.resume()
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
    child.stdout.on("data", (chunk) => (stdout += String(chunk)))
    child.on("error", () => {
      clearTimeout(timer)
      resolve({ code: 127, stdout })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: inputFailed ? 1 : code ?? 1, stdout })
    })
    child.stdin.end(input)
  })
}

export function mentionsPublication(command: string): boolean {
  return rx.publication.test(command)
}

export async function requiresBranchPolicy(policy: string, command: string, cwd: string) {
  if (!mentionsPublication(command)) return false
  const result = await runPolicy(policy, JSON.stringify({
    classify_read: true, tool_input: { command }, cwd,
  }), cwd)
  // An old, unavailable or inconclusive checker must keep the previous guard.
  try { return result.code !== 0 || JSON.parse(result.stdout)?.plain_read !== true }
  catch { return true }
}

// The live hook passes the whole shell command to the single validator.
// The resource-only form remains useful for evaluating individual requests.
export async function evaluateBranchPolicy(
  policy: string,
  resources: string[],
  options: Options,
): Promise<PolicyDecision | null> {
  if (!existsSync(policy)) return null
  let best: PolicyDecision | null = null
  const parts = options.command === undefined ? resources.flatMap(r => shellParts(r) ?? [r]) : [options.command]
  let publication = parts.some(mentionsPublication)
  // The scanner also returns search patterns as resources. Only apply the
  // extra compound-publication fallback if a candidate is not a proven read.
  // Still evaluate the actual policy and any local restrictions below.
  if (publication && parts.length > 1 && options.command === undefined && !options.local) {
    publication = false
    for (const part of parts) {
      if (await requiresBranchPolicy(policy,part,options.cwd)) {
        publication = true
        break
      }
    }
  }
  for (const resource of parts) {
    const command = options.command === undefined ? resource.replace(/ +2>&1$/, "") : resource
    const result = await runPolicy(
      policy,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        cwd: options.cwd,
      }),
      options.cwd,
      options.env,
    )
    let rule: PolicyDecision | undefined
    try {
      if (result.code !== 0) throw new Error()
      const out = JSON.parse(result.stdout || "{}")
      const decision = String(out?.hookSpecificOutput?.permissionDecision ?? "")
      const reason = String(out?.hookSpecificOutput?.permissionDecisionReason ?? "")
      if (Object.hasOwn(RANK, decision)) rule = {decision:decision as Effect,reason}
      else if (result.stdout.trim() && Object.keys(out).length) throw new Error()
    } catch {
      rule = {decision:"ask",reason:"Не удалось проверить политику веток"}
    }
    const local = publication ? options.local?.(resource,rule?.decision) : undefined
    if (local && (!rule || RANK[local] > RANK[rule.decision]))
      rule = {decision:local,reason:"Проверка отдельной операции"}
    if (!rule && parts.length > 1 && publication)
      rule = {decision:"ask",reason:"Операция вне политики веток"}
    if (rule && (!best || RANK[rule.decision] > RANK[best.decision])) best = rule
  }
  return best
}
