import { execFileSync, spawn } from "node:child_process"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { agentDir } from "./config.ts"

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
  const m = /^timeout +(?:(?:--foreground|--preserve-status|--verbose|-v|(?:-k *|--kill-after=)\d+(?:\.\d+)?[smhd]?|(?:-s *|--signal=)[A-Z0-9]+) +)*(?:-- +)?\d+(?:\.\d+)?[smhd]? +([^ -].*)$/.exec(cmd)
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

function shellMatches(cmd:string, r:Rule) {
  const pattern = (s:string) => s.replace(/[.+^${}()|[\]\\]/g,"\\$&").replaceAll("*",".*").replaceAll("?",".")
  return new RegExp("^"+pattern(r.action)+"$").test("shell") &&
    (new RegExp("^"+pattern(r.resource)+"$","s").test(cmd) || r.resource === cmd+" *")
}

export function inheritsShell(raw:string, inner:string, rules:Rule[]) {
  if (!onlyShellFallback(raw,rules)) return false
  const rule = rules.findLast(r => shellMatches(inner,r))
  return rule?.action === "shell" && rule.effect === "allow"
}

// For a literal Python command, require the initial MUAGBA fallback to be
// the last match. Consider OpenCode's single-character wildcards as well.
export function onlyShellFallback(cmd:string, rules:Rule[]) {
  const first = rules[0]
  const offset = first?.action === "*" && first.resource === "*" && first.effect === "allow" ? 1 : 0
  const fallback = rules[offset]
  if (fallback?.action !== "*" || fallback.resource !== "*" || fallback.effect !== "ask") return false
  return !rules.slice(offset+1).some(r => shellMatches(cmd,r))
}

export function simpleFeaturePush(command:string) {
  return /^git push (?:-u |--set-upstream )?origin (?:feature|fix|docs|chore|hotfix)\/[\w.-]+$/.test(command)
}

// This only checks Git and the hook. The caller must also verify the Location rules.
export function registeredPushWorktree(root:string, cwd:string, policy:string) {
  if (root === cwd) return false
  const git = (dir:string, ...args:string[]) => execFileSync("git",["-C",dir,...args],{
    encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"],
  })
  const present = (path:string) => !!lstatSync(path,{throwIfNoEntry:false})
  try {
    if (realpathSync.native(cwd) !== cwd) return false
    const records = git(root,"worktree","list","--porcelain","-z").split("\0\0")
    if (!records.some(r => r.startsWith(`worktree ${cwd}\0`) && !r.includes("\0prunable"))) return false
    if (git(cwd,"rev-parse","--path-format=absolute","--git-common-dir").trimEnd() !== join(root,".git"))
      return false
    const localPolicy = join(agentDir(cwd),"hooks","branch_policy.py")
    if (present(localPolicy) && (realpathSync.native(localPolicy) !== localPolicy ||
        !lstatSync(localPolicy).isFile() || !readFileSync(localPolicy).equals(readFileSync(policy)))) return false
    if (git(root,"config","--null","--list") !== git(cwd,"config","--null","--list")) return false
    const origin = git(root,"remote","get-url","--push","--all","origin")
    return /^[^\r\n]+\n$/.test(origin) && git(cwd,"remote","get-url","--push","--all","origin") === origin
  } catch { return false }
}

// Changing workdir does not load another Location's permissions.
export function inheritedPushWorktree(root:string, cwd:string, policy:string) {
  if (!cwd.startsWith(root+sep)) return false
  try {
    for (let dir = cwd; relative(root,dir); dir = dirname(dir)) {
      for (const local of [dir,join(dir,".opencode")])
        if (["opencode.json","opencode.jsonc"].some(file=>lstatSync(join(local,file),{throwIfNoEntry:false}))) return false
      if (["agents","agent"].some(name=>lstatSync(join(dir,".opencode",name),{throwIfNoEntry:false}))) return false
    }
    return registeredPushWorktree(root,cwd,policy)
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
  const remote = /^(git push|gh pr create|gh pr merge) /.exec(cmd)?.[1]
  if (remote && branch === "allow" && (rule?.effect === "allow" ||
      rule?.resource === remote+" *" && rule.action === "shell" ||
      useBasePublication && onlyShellFallback(cmd,rules))) {
    if (remote === "git push")
      return simpleFeaturePush(cmd) ? "allow" : "ask"
    return "allow"
  }
  if (rule?.effect === "allow" && (/^git add (?:-- )?(?:\.|[\w][\w./-]*)$/.test(cmd) ||
      /^git commit -m (?:'[^']+'|"[^"$`\\]+"|[\w.-]+)$/.test(cmd))) return "allow"
  return "ask"
}
type Options = {
  cwd: string; env?: Record<string, string | undefined>
  protectedPushOnly?: boolean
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
    child.stdout.on("data", (chunk) => (stdout += String(chunk)))
    child.on("error", () => {
      clearTimeout(timer)
      resolve({ code: 127, stdout })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout })
    })
    child.stdin.end(input)
  })
}

// Проектная политика веток — образец в `.opencode/hooks/branch_policy.py`.
// Файла нет — правила нет: схему веток проект выбирает сам. Из нескольких
// простых команд берётся самая строгая.
export async function evaluateBranchPolicy(
  policy: string,
  resources: string[],
  options: Options,
): Promise<PolicyDecision | null> {
  if (!existsSync(policy)) return null
  let best: PolicyDecision | null = null
  const parts = resources.flatMap(r => shellParts(r) ?? [r])
  const publication = parts.some(p => /\b(?:push|gh pr (?:merge|create))\b/.test(p))
  for (const resource of parts) {
    const command = resource.replace(/ +2>&1$/, "")
    const result = await runPolicy(
      policy,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        cwd: options.cwd,
        protected_push_only: options.protectedPushOnly,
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
