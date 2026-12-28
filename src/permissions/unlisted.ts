import { shellParts } from "../policy.ts"
import type { Rule } from "../permissions.ts"

// Keep fallback consent separate from mandatory assertions and native grants.
export const unlisted = "muagba_unlisted"
const name = /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/

export function fallbackConsent(tool:string, command:string | undefined, rules:readonly Rule[]) {
  if (!name.test(tool)) return
  if (tool !== "shell") return {resource:`tool:${tool}`, pattern:`tool:${tool}`}
  if (!command || shellParts(command)?.length !== 1) return
  const program = command.split(/\s/)[0]
  if (!name.test(program) || rules.some(r=>r.action === "shell" && r.resource.split(" ")[0] === program)) return
  return {resource:`shell:${command}`, pattern:`shell:${program} *`}
}

export function portableConsent(resource:string) {
  if (resource.startsWith("tool:")) return name.test(resource.slice(5))
  return resource.startsWith("shell:") && resource.endsWith(" *") && name.test(resource.slice(6,-2))
}
