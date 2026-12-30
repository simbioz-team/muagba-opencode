import { join } from "node:path"
import { readConfiguration } from "../configuration/index.ts"
import schema from "./defaults/project.schema.json" with { type: "json" }

type Tools = Record<"reads" | "writes" | "local" | "coordinatorOnly" | "ownLinkedTreeWithoutForce", string[]>
type Fallback = Record<"unmatched" | "local" | "routineDay" | "ownLinkedTreeWithoutForce", "allow" | "ask">
type Settings = Record<"files" | "mainFiles" | "linkedFiles" | "directories", string[]>

const config = readConfiguration(join(import.meta.dirname, "defaults/project.yaml"), schema)
export const tools = config.tools as Tools
export const deferAtNight = new Set(config.deferAtNight as string[])
export const fallback = config.fallback as Fallback
export const managed = config.managedSettings as Settings
const trustedDefaults = config.trustedDefaults as {action:string;resource:string}[]
export function trustedDefault(rule:{action:string;resource:string}) {
  return trustedDefaults.some(r=>r.action===rule.action && r.resource===rule.resource)
}
const owner = config.ownerConnection as {name:string; reads:string[]}
const prefix = owner.name + "_"
export function ownerApproval(action:string) {
  return action.startsWith(prefix) && !owner.reads.includes(action.slice(prefix.length))
}

const names = Object.values(tools).flat()
if (new Set(names).size !== names.length) throw new Error("project.yaml: conflicting tool groups")
export const localTools = new Set([...tools.local, ...tools.reads, ...tools.writes])
