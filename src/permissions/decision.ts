import { relative, resolve } from "node:path"
import { readFileSync } from "node:fs"
import { shellParts } from "../policy.ts"
import { fileOperations, isInside, canonicalPath } from "../project-permissions.ts"
import type { ResolveConnection } from "./connection-hooks.ts"
import { loadLayers } from "./layers.ts"
import { tools } from "./project-defaults.ts"
import marker from "../configuration/update-marker.json" with { type: "json" }

export type Mode = "day" | "night"
type Layers = NonNullable<ReturnType<typeof loadLayers>>
export type Decision = ReturnType<Layers["decide"]>
const rank = { allow: 0, ask: 1, deny: 2 }
// Only recognize path globs in simple, option-free file lists. Do not
// broaden the parser used for saved approvals, publications or night grants.
export function fileListStages(command: string) {
  const [first, ...rest] = command.split("|")
  const files = /^(?:wc -l|node --test(?: --test-reporter=dot)?|git add|git commit -m '[^'\r\n]*' --) +(.+)$/.exec(first.trim())?.[1]
  if (!files?.includes("*") || files.includes("**") || /[\r\n]/.test(command) ||
      files.split(/ +/).some(path=>[".",".."].includes(path.split("/").at(-1)!) ||
        !/^(?:\w[\w.-]*|(?:\w[\w.-]*\/)+[\w.*-]+)$/.test(path)) ||
      rest.some(part=>!/^ *(?:head|tail) -\d+ *$/.test(part))) return null
  return [first,...rest].map(part=>part.trim())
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
  for (const resource of resources.length ? resources : ["*"]) {
    const simple = action === "shell" ? shellParts(resource) : [resource]
    const stages = simple ?? (daytime && role === "build" ? fileListStages(resource) : null)
    for (const subject of new Set([resource, ...stages ?? []])) {
      const binding = await connection?.(action, [subject])
      // An independent restriction cannot replace a stricter file result.
      const file = binding?.authoritative && !binding.layer ? undefined : binding
      let decision = layers.decide(action, subject, role, file)
      // Unknown identity, unavailable server and native restrictions stay
      // authoritative even if a more general role permits tool use.
      const boundary = binding?.layer ? binding.boundary : binding?.authoritative ? binding : undefined
      if (boundary && boundary.effect !== "allow" && rank[boundary.effect] >= rank[decision.effect]) {
        const {effect,source} = boundary
        decision = {effect, source, trace:[...decision.trace, {effect,source,group:effect,position:0}]}
      }
      const restriction = !simple && stages && subject.includes("*") && layers.fileRestriction(subject,role)
      if (restriction && rank[restriction.effect] >= rank[decision.effect])
        decision = {effect:restriction.effect, source:restriction.source, trace:[...decision.trace,restriction]}
      if (!stages && decision.effect === "allow")
        decision = { ...decision, effect: "ask", source: "shell: неоднозначная команда" }
      if (!result || rank[decision.effect] > rank[result.effect] ||
          (decision.effect === result.effect && !result.trace.length && decision.trace.length))
        result = decision
    }
  }
  return result!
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
