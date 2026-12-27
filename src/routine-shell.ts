import { join } from "node:path"
import { readConfiguration } from "./configuration/index.ts"
import { ruleMatches } from "./night.ts"
import schema from "./permissions/legacy/routine.schema.json" with { type: "json" }

const routine = readConfiguration(join(import.meta.dirname, "permissions/legacy/routine.yaml"), schema)
const common = routine.common as string[]
const writes = routine.writes as string[]
if (writes.some(pattern => common.includes(pattern)))
  throw new Error("legacy/routine.yaml: conflicting command groups")

export function routineShell(writable: boolean) {
  return writable ? [...common, ...writes] : [...common]
}

export function isRoutineShell(command: string, writable: boolean) {
  return routineShell(writable).some(pattern =>
    ruleMatches(pattern, command) || pattern === `${command} *`)
}
