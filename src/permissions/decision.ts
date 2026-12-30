import { posix, relative, resolve } from "node:path"
import { readFileSync } from "node:fs"
import { shellParts } from "../policy.ts"
import { fileOperations, isInside, canonicalPath } from "../project-permissions.ts"
import type { ResolveConnection } from "./connection-hooks.ts"
import { connectionPolicyDir } from "./connection-rules.ts"
import { loadLayers, personalPermissions } from "./layers.ts"
import { tools } from "./project-defaults.ts"
import marker from "../configuration/update-marker.json" with { type: "json" }

export type Mode = "day" | "night"
type Layers = NonNullable<ReturnType<typeof loadLayers>>
type LayerDecision = ReturnType<Layers["decide"]>
export type Decision = LayerDecision & { relatedRules?: LayerDecision["trace"] }
const rank = { allow: 0, ask: 1, deny: 2 }
// Only recognize path globs in simple, option-free file lists. Do not
// broaden the parser used for saved approvals, publications or night grants.
const fileCommand = /^(wc -l|node --test(?: --test-reporter=dot)?|git add|git commit -m '[^'\r\n]*' --) +(.+)$/s
const diffPaths = /^(git diff --stat [\w][\w./-]* --) +(.+)$/s

// A quoted delimiter makes stdin literal. Require its first occurrence on
// a line of its own to end the entire input; never absorb a second command.
export function literalProgram(command: string) {
  const header = /^((?:STATIC=1 )?python3 (?:-u )?-|node --input-type=module(?: -)?) <<'([A-Za-z_][A-Za-z_0-9]*)'\n/.exec(command)
  if (!header || /[\r\0]/.test(command)) return null
  const lines = command.slice(header[0].length).split("\n")
  if (lines.at(-1) === "") lines.pop()
  if (!lines.length || lines.indexOf(header[2]) !== lines.length - 1) return null
  // Unbuffered output does not change restrictions on the stdin program.
  return header[1].endsWith("-u -") ? [header[1].replace("-u -","-"),header[1]] : [header[1]]
}

// Only fixed forms from the daytime build workflow. Keep the original text
// for policy matching; a variable never supplies a program, flag or pipe.
export function buildStages(command: string) {
  const literal = literalProgram(command)
  if (literal) return literal
  if (/^git rev-parse v\d+\.\d+\.\d+\^\\\{commit\\\}$/.test(command))
    return [command,command.replaceAll("\\","")]
  if (/^python3 ~\/(?:[\w.-]+\/)*[\w.-]+\.py --preview$/.test(command) ||
      /^git log -\d+ --oneline --first-parent [\w./-]+~\d+$/.test(command) ||
      /^ls -d ~\/develop\/\*opencode\* ~\/develop\/\*\/\*opencode\*$/.test(command) ||
      /^[\w.][\w./*-]*(?: [\w.][\w./*-]*)*$/.test(diffPaths.exec(command)?.[2] ?? "")) return [command]
  const diff = /^git diff --stat \$\((git merge-base [\w./-]+ [\w./-]+)\) [\w./-]+(?: \| head -\d+)?$/.exec(command)
  if (diff) return [...command.split(" | "),diff[1]]
  const api = /^opencode api get (?:\/api\/session\/\$OPENCODE_SESSION_ID|"\/api\/(?:experimental\/)?session\/\$OPENCODE_SESSION_ID(?:\/(?:log|message))?(?:\?[a-z]+=\d+(?:&follow=false)?)?")(?= \||$)/.exec(command)
  if (api) {
    const tail = command.slice(api[0].length)
    if (!tail) return [api[0]]
    if (/^ \| (?:head -c \d+|python3 -c '[^'\r\0]*')$/.test(tail))
      return [api[0],tail.slice(3)]
  }
  if (/^ls -d ~\/\.cache\/opencode\/\*(?: \| head -\d+)?$/.test(command) ||
      command === "ls -ld ~/.cache/opencode/npm ~/.local/share/opencode/*plugin*" ||
      /^(?:ls -l[hd] (?:\/tmp\/[\w.*-]+(?: \/tmp\/[\w.*-]+)*|~\/\.local\/share\/opencode(?:\/[\w.*-]+)?)|git ls-files \.opencode\/\*)(?: \| (?:head|tail) -\d+)?$/.test(command))
    return command.split(" | ")
  const log = / > \/tmp\/[A-Za-z0-9][\w.-]*\.log 2>&1$/.exec(command)
  if (log) {
    const check = command.slice(0,log.index)
    if (/^(?:make setup$|node --test |python3 tests\/e2e\/|MUAGBA_GATE_BASE=[a-f0-9]{7,40} \.\/\.opencode\/check\.sh --ready$)/.test(check) &&
        shellParts(check)?.length === 1) return [check]
  }
  return null
}

export function fileListStages(command: string) {
  const [first, ...rest] = command.split("|")
  const files = fileCommand.exec(first.trim())?.[2]
  if (!files?.includes("*") || files.includes("**") || /[\r\n]/.test(command) ||
      files.split(/ +/).some(path=>[".",".."].includes(path.split("/").at(-1)!) ||
        !/^(?:\w[\w.-]*|(?:\w[\w.-]*\/)+[\w.*-]+)$/.test(path)) ||
      rest.some(part=>!/^ *(?:head|tail) -\d+ *$/.test(part))) return null
  return [first,...rest].map(part=>part.trim())
}

// Git interprets even quoted pathspecs. Approximate them with policy globs
// only for detecting overlapping restrictions, never for granting access.
function gitPaths(prefix: string, operand: string) {
  const magic = /^:\(([^)]*)\)/.exec(operand)
  const flags = magic?.[1].split(",") ?? []
  const short = magic ? "" : /^:[/!^]*:?/.exec(operand)?.[0] ?? ""
  const exclude = flags.includes("exclude") || /[!^]/.test(short)
  const path = operand.slice((magic?.[0] ?? short).length)
  const normalized = posix.normalize(path).replace(/\/$/, "")
  const glob = normalized === "." ? "*" : flags.includes("literal") ? normalized :
    normalized.replace(/\*\*\/|\[.*\]|\?|\{.*\}/g, "*").replace(/\*+/g, "*")
  // A path may also select a directory and all its descendants.
  const patterns = exclude ? [] : [`${prefix} ${glob}`]
  if (!exclude && !glob.includes("*")) patterns.push(`${prefix} ${glob}/*`)
  return {patterns, ignoreCase:flags.includes("icase")}
}

// Extra subjects are for restrictions only. Never use this scan to grant
// an opaque command. An unsupported operand must not hide a later stage.
function listChecks(command: string) {
  const checks = new Set<string>()
  const git = new Map<string,ReturnType<typeof gitPaths>>()
  const stages: string[] = []
  let words: string[] = [], word = "", quote = "", escaped = false
  function flush() {
    if (word) words.push(word)
    word = ""
  }
  function stage() {
    flush()
    if (!words.length) return
    const text = words.join(" ")
    stages.push(text)
    // Keep the original stage and check argv even for pipelines without a file list.
    const argv = words.filter(word=>!/^\d*[<>]&(?:\d+|-)$/.test(word))
    const plain = argv.join(" ")
    if (argv.length && argv.length !== words.length) checks.add(plain)
    const match = fileCommand.exec(plain) ?? diffPaths.exec(plain)
    if (match) {
      const start = plain.length - match[2].length
      const specs = new Map<string,ReturnType<typeof gitPaths>>()
      let offset = 0
      for (const raw of argv) {
        if (offset >= start && !raw.startsWith("-")) {
          const literal = raw.replace(/'([^']*)'|"([^"]*)"|\\(.)/g,"$1$2$3")
          for (const path of [raw,literal,literal.replace(/^(?:\.\/)+/, "")])
            if (path) checks.add(`${match[1]} ${path}`)
          if (match[1].startsWith("git ") && literal)
            specs.set(`${match[1]} ${literal}`,gitPaths(match[1],literal))
        }
        offset += raw.length + 1
      }
      // With exclusions alone Git starts from all paths.
      const all = specs.size && ![...specs.values()].some(spec=>spec.patterns.length)
      if (all) for (const spec of specs.values()) spec.patterns.push(`${match[1]} *`)
      for (const [key,spec] of specs) git.set(key,spec)
    }
    words = []
  }
  for (const char of command) {
    if (escaped) {
      escaped = false
    } else if (char === "\\" && quote !== "'") {
      escaped = true
    } else if (quote) {
      if (char === quote) quote = ""
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === "&" && /[<>]$/.test(word)) {
      // File descriptor duplication (2>&1, <&0) stays in this word.
    } else if ("|;&\n".includes(char)) {
      stage()
      continue
    } else if (char === " " || char === "\t") {
      flush()
      continue
    }
    word += char
  }
  stage()
  if (checks.size) for (const text of stages) checks.add(text)
  return {operands:checks,git}
}
const policyPaths = [
  ...readFileSync(new URL("./defaults/policy-paths.txt",import.meta.url),"utf8").trim().split(/\r?\n/),
  marker.path,
]

// Each subject has its own ordered policy. A later subject cannot grant
// access to a different file or command in the same tool invocation.
export async function resolveOperation(layers: Layers, action: string, resources: string[],
    role?: string, connection?: ResolveConnection, daytime = false): Promise<Decision> {
  let result: Decision | undefined
  const evidence = new Map<string,Decision["trace"][number]>()
  const inputs = (resources.length ? resources : ["*"]).map(resource=>{
    const list = action === "shell" && role === "build" ? listChecks(resource) : undefined
    return {resource, operands:list?.operands ?? new Set<string>(), git:list?.git}
  })
  const list = inputs.some(input=>input.operands.size > 0)
  for (const {resource, operands, git} of inputs) {
    const simple = action === "shell" ? shellParts(resource) : [resource]
    const stages = simple ?? (daytime && role === "build" ? fileListStages(resource) ?? literalProgram(resource) ??
      (layers.decide(action,resource,role).source === `${connectionPolicyDir}/roles/build.yaml` ? buildStages(resource) : null) : null)
    // Keep whole-command and stage restrictions. Also check each operand
    // in isolation so a neighbouring path cannot hide a restricted file.
    for (const subject of new Set([resource, ...stages ?? [], ...operands])) {
      const binding = await connection?.(action, [subject])
      // An independent restriction cannot replace a stricter file result.
      const file = binding?.authoritative && !binding.layer ? undefined : binding
      const pattern = subject.includes("*") && ((!simple && !!stages) || (operands.has(subject) && (daytime || !!simple)))
      const overlap = git?.get(subject) ?? (pattern ? {patterns:[subject]} : undefined)
      let decision = layers.decide(action, subject, role, file, overlap)
      // Unknown identity, unavailable server and native restrictions stay
      // authoritative even if a more general role permits tool use.
      const boundary = binding?.layer ? binding.boundary : binding?.authoritative ? binding : undefined
      if (boundary && boundary.effect !== "allow" && rank[boundary.effect] >= rank[decision.effect]) {
        const {effect,source} = boundary
        decision = {effect, source, trace:[...decision.trace, {effect,source,group:effect,position:0}]}
      }
      if (!stages && decision.effect === "allow")
        decision = { ...decision, effect: "ask", source: "shell: неоднозначная команда" }
      if (action === "shell") for (const item of decision.trace) evidence.set(JSON.stringify(item),item)
      if (!result || rank[decision.effect] > rank[result.effect] ||
          (decision.effect === result.effect && ((!result.trace.length && decision.trace.length) ||
            (list && decision.source === personalPermissions && result.source !== personalPermissions))))
        result = decision
    }
  }
  // An unmatched stage delegates to the project hook. Adding another
  // stage's trace would turn that fallback into an explicit policy ask.
  if (!list) return result!
  if (!result?.trace.length) {
    const relatedRules = [...evidence.values()]
    return relatedRules.some(rule=>rule.file === personalPermissions) ? {...result!, relatedRules} : result!
  }
  // Keep the decisive rule last, without losing other paths' provenance.
  for (const item of result.trace) evidence.delete(JSON.stringify(item))
  return {...result, trace:[...evidence.values(), ...result.trace]}
}

export function toolSubjects(root: string, main: string, event: any) {
  const {tool, input = {}} = event
  if (tool === "shell") return {action: tool, resources: [String(input.command ?? "")]}
  if (tools.writes.includes(tool)) {
    const resources = fileOperations(tool, input).flatMap(op => op.to ? [op.path, op.to] : [op.path])
      .map(path => {
        const absolute = resolve(root, path)
        const target = canonicalPath(absolute)
        for (const checkout of new Set([root, main])) {
          for (const name of policyPaths) {
            const dir = resolve(checkout, name)
            if ([absolute, target].some(file => isInside(dir, file) || isInside(file, dir)))
              throw new Error("MUAGBA: настройки разрешений меняет владелец")
          }
        }
        if (target !== absolute) throw new Error("MUAGBA: неоднозначный путь редактирования")
        return relative(root, target)
      })
    return {action: "edit", resources}
  }
  const path = input.path ?? input.filePath
  return {action:tool, resources:typeof path === "string" ? [relative(root, resolve(root, path))] : ["*"]}
}

export function policyForLaunch(main: string, mode: Mode) {
  try {
    return {layers: loadLayers(main, mode), invalid: false}
  } catch {
    return {layers: undefined, invalid: true}
  }
}
