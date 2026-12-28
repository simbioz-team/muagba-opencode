import { join } from "node:path"
import { parseProjectPermissions, permissionsFile, readPolicyFile, type ProjectPermissions } from "../project-permissions.ts"
import {
  baseShell, checkCommand, needsApproval, nightGrant, owner, ownerAllows, protectedInvocation,
  readerDenied, readers, roleRules, validateProfiles, writers, type Policy,
} from "../permissions.ts"
import { settings } from "./legacy/settings.ts"
import { routineShell } from "../routine-shell.ts"
import { fallbackOffset, permissionMatches } from "../policy.ts"

export type ProjectPolicy = ProjectPermissions & { grants?: Policy }

// Profiles are an input format, never a choice of runtime or sandbox.
export function loadProjectPolicy(main: string): ProjectPolicy {
  const raw = readPolicyFile(join(main, permissionsFile))
  const empty: ProjectPermissions = {version:2, allow:[], ask:[], deny:[]}
  if (raw === undefined) return empty
  if (!raw || typeof raw !== "object" || !("version" in raw)) throw Error("Expected permissions version 2")
  const {version, profiles, worktreeCheckSha256, auditShellRechecks, ...rules} = raw as Record<string,unknown>
  if (version !== 1 && version !== 2) throw Error("Unknown permissions version")
  if (version === 1 && Object.keys(rules).length) throw Error("Unexpected field in imported permissions")
  const policy = version === 1 ? empty : parseProjectPermissions({version,...rules})!
  if (version === 2 && profiles === undefined && worktreeCheckSha256 === undefined &&
      auditShellRechecks === undefined) return policy
  const grants = validateProfiles(main,{profiles,worktreeCheckSha256,auditShellRechecks} as Policy)
  return {...policy,grants}
}

export function profileEffect(policy: ProjectPolicy, role: string, action: string,
    resources: string[], root: string, night: boolean, cwd = root) {
  const grants = policy.grants
  if (readerDenied(role,action,resources)) return "deny"
  if (!grants || !(readers.has(role) || writers.has(role))) return
  if (night && action !== "shell" && !nightGrant(grants,role,action,resources,root)) return
  const rules = roleRules(grants,role,root).filter(rule => rule.action === action && rule.effect === "allow")
  if (!resources.length || !resources.every(value =>
    rules.some(rule => permissionMatches(rule.resource,value,true)))) return
  if (action === "shell" && resources.some(command =>
    !ownerAllows(grants,role,command,night) && !checkCommand(grants,role,command,root,cwd) &&
    (protectedInvocation(command,cwd,root) || needsApproval(grants,role,command,cwd,night,root)))) return
  return "allow"
}

export function applyProfile(editor: any, policy: ProjectPolicy, root: string, roles: Iterable<string>) {
  const {grants} = policy
  if (!grants) return
  const registered = new Set([owner,...roles])
  for (const id of registered) {
    if (!readers.has(id) && !writers.has(id)) continue
    editor.update(id,(agent: any) => {
      // V2 handles unmatched calls. A second wildcard ask would also mask
      // connection decisions in OpenCode before the tool executes.
      const existing = agent.permissions ?? []
      const offset = fallbackOffset(existing)
      const rules = roleRules(grants,id,root).filter(rule => rule.effect !== "ask")
      agent.permissions = [...existing.slice(0,offset),...rules,...existing.slice(offset)]
    })
  }
  const commands = [...baseShell,...routineShell(false)]
  for (const id of settings.builtinReaders) if (!registered.has(id)) {
    editor.update(id,(agent:any) => {
      agent.permissions = [...commands.map(resource=>({action:"shell",resource,effect:"allow"})),
        ...(agent.permissions ?? [])]
    })
  }
}
