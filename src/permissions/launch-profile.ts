import { existsSync, lstatSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { readConfiguration } from "../configuration/index.ts"
import { ruleMatches } from "../night.ts"
import type { Rule } from "../permissions.ts"
import { connectionPolicyDir } from "./connection-rules.ts"
import schema from "./launch-profile.schema.json" with { type: "json" }

export type IsNight = (sessionID?: string) => boolean | Promise<boolean>
export type ProfileEffect = (action: string, resources: readonly string[]) =>
  { effect: "ask" | "deny"; source: string } | undefined

type Lookup = (sessionID: string) => Promise<{ parentID?: string | null } | undefined>

export function createLaunchProfiles(root: string, mode: string | undefined, closed: string, lookup: Lookup) {
  function load(name: "day" | "night") {
    const file = join(root, connectionPolicyDir, `${name}.yaml`)
    try {
      const stat = lstatSync(file, {throwIfNoEntry:false})
      if (!stat) return {rules: [], file}
      if (!stat.isFile() || realpathSync(file) !== file) throw new Error("ожидается обычный файл проекта")
      return {rules:(readConfiguration(file, schema).rules ?? []) as Rule[], file}
    } catch (error) {
      return {rules: [], file, error: error instanceof Error ? error.message : String(error)}
    }
  }
  const night = mode === "night"
  const profile = load(night ? "night" : "day")

  // The trusted launcher selects the process mode. A child cannot choose a
  // different one in metadata, via its own closure marker, or on lookup error.
  const isNight: IsNight = async (sessionID) => {
    if (!night) return false
    const visited = new Set<string>()
    while (sessionID && /^[\w-]+$/.test(sessionID) && !visited.has(sessionID)) {
      visited.add(sessionID)
      const session = await lookup(sessionID).catch(() => undefined)
      if (!session) return true
      if (!session.parentID) return !existsSync(join(closed, `${sessionID}.json`))
      sessionID = session.parentID
    }
    return true
  }
  // The legacy "closed" marker restores human confirmations only. It never
  // replaces the profile selected at launch; the next day launch loads those rules.
  const restriction: ProfileEffect = (action, resources) => {
    if (profile.error) return {effect:"deny", source:`${profile.file}: ${profile.error}`}
    const subjects = resources.length ? resources : ["*"]
    const effects = profile.rules.filter(rule => ruleMatches(rule.action, action) &&
      subjects.some(resource => ruleMatches(rule.resource, resource))).map(rule => rule.effect)
    if (effects.includes("deny")) return {effect:"deny", source:profile.file}
    if (effects.includes("ask")) return {effect:"ask", source:profile.file}
  }
  return {isNight, restriction}
}
