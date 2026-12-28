import { join } from "node:path"
import { readConfiguration } from "./configuration/index.ts"
import { ruleMatches } from "./night.ts"
import schema from "./permissions/legacy/routine.schema.json" with { type: "json" }

const routine = readConfiguration(join(import.meta.dirname, "permissions/legacy/routine.yaml"), schema)
const common = routine.common as string[]
const writes = routine.writes as string[]
const diagnostics = routine.diagnostics as string[]
const queries = new Set(routine.serviceQueries as string[])
const properties = new Set(routine.serviceProperties as string[])

// OpenCode globs cannot validate repeated -p options. Check every requested
// property, including comma-separated lists, before trusting a show request.
export function serviceQuery(command: string): boolean | undefined {
  const [tool,...args] = command.trim().split(/\s+/)
  if (tool !== "systemctl") return
  while (["--user","--system","--no-pager","--no-legend","--quiet"].includes(args[0])) args.shift()
  const verb = args.shift()
  if (!verb || (verb !== "show" && !queries.has(verb))) return
  let selected = false
  for (let i=0;i<args.length;i++) {
    const arg = args[i]
    if (/^[\w@.:*][\w@.:\-*]*$/.test(arg) || /^--(?:no-pager|no-legend|quiet|plain|full|failed|value|user|system|all|reverse|no-block)$/.test(arg) ||
        /^--(?:type|state|lines|output)=[\w,-]+$/.test(arg) || /^-(?:[alq]+|n\d+)$/.test(arg)) continue
    if (/^(?:-n|-o|-t|--lines|--output|--type|--state)$/.test(arg) && /^[\w][\w,-]*$/.test(args[i+1] ?? "")) {
      i++
      continue
    }
    if (verb !== "show") return false
    const list = arg === "-p" || arg === "--property" ? args[++i] :
      /^(?:-p|--property=)(.+)$/.exec(arg)?.[1]
    if (!list || !list.split(",").every(name=>properties.has(name))) return false
    selected = true
  }
  return verb !== "show" || selected
}
if (writes.some(pattern => common.includes(pattern)))
  throw new Error("legacy/routine.yaml: conflicting command groups")

export function routineShell(writable: boolean) {
  return writable ? [...common, ...writes] : [...common]
}

export function isRoutineShell(command: string, writable: boolean) {
  // Diagnostics only exempt a native grant from a second daytime question.
  // Do not install them as role grants ahead of project approval.
  return serviceQuery(command) ?? [...diagnostics,...routineShell(writable)].some(pattern =>
    ruleMatches(pattern, command) || pattern === `${command} *`)
}
