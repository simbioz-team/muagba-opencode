import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { OpenCodeClient, PermissionSavedInfo } from "@opencode/client"
import type { usePlugin } from "@opencode/plugin/tui"
import { withOrchestrationLock } from "../shared/runtime-lock.ts"
import { portableConsent, unlisted } from "./unlisted.ts"

// Only retain known portable patterns. Even a shell prefix can contain a
// credential, an absolute working directory or a literal command argument.
function personalRule({id, action, resource}: PermissionSavedInfo) {
  if (action === unlisted && portableConsent(resource)) return {id, action, resource}
  if (action === "shell" && /^(?:git (?:status|diff|log|show)|npm|npm (?:test|run)|ls|pwd) \*$/.test(resource))
    return {id, action, resource}
  if (resource === "*" && /^(read|edit|grep|glob|shell|skill|subagent)$/.test(action))
    return {id, action, resource}
  return {id, reason: "private-or-nonportable"}
}

export async function syncSavedPermissions(client: Pick<OpenCodeClient, "permission"> | null, projectID: string,
  state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state")) {
  return syncProjectRules(projectID, async () => {
    if (!client) throw new Error("Disconnected")
    return client.permission.saved.list({projectID}, {signal: AbortSignal.timeout(5000)})
  }, state)
}

export async function syncProjectRules(projectID:string, list:()=>Promise<readonly PermissionSavedInfo[]>,
  state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state")) {
  if (!isAbsolute(state) || !/^[a-zA-Z0-9_-]+$/.test(projectID)) return
  const root = join(state, "muagba")
  const dir = join(root, projectID)
  for (const path of [root, dir]) {
    mkdirSync(path, {recursive: true, mode: 0o700})
    const info = lstatSync(path)
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o022)) return
  }
  const file = join(dir, "permissions.local.json")
  const version = () => lstatSync(file, {bigint: true, throwIfNoEntry: false})?.ctimeNs
  // Never hold a synchronous lock over network I/O. If another client
  // published while we fetched, read the authoritative list again.
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = version()
    let snapshot
    try {
      const saved = await list()
      const rules = new Map(saved.filter(rule => rule.projectID === projectID)
        .map(rule => [rule.id, personalRule(rule)]))
      snapshot = {projectID, stale: false, rules: [...rules.values()]}
    } catch {
      snapshot = {projectID, stale: true, rules: []}
    }
    const text = JSON.stringify(snapshot, null, 2) + "\n"
    try {
      if (withOrchestrationLock(`${file}.lock`, () => {
        if (before !== version()) return false
        const draft = `${file}.${randomUUID()}.tmp`
        writeFileSync(draft, text, {mode: 0o600, flag: "wx"})
        renameSync(draft, file)
        return true
      })) return snapshot.rules
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      await delay(50 * (attempt + 1))
    }
  }
  throw new Error("Permission snapshot busy")
}

// The server plugin's PermissionDomain does not expose saved.list in V2.
// The TUI client is bound to the actual service, including standalone mode.
export function watchSavedPermissions({client, data, location}: ReturnType<typeof usePlugin>, state?: string) {
  const pending = new Map<string, string>()
  let currentProject: string | undefined
  const refresh = async (sessionID?: string) => {
    try {
      const options = {signal: AbortSignal.timeout(5000)}
      let projectID: string
      if (sessionID) {
        projectID = (data.session.get(sessionID) ?? await client.session.get({sessionID}, options)).projectID
      } else {
        try {
          projectID = (await client.location.get({location}, options)).project.id
          currentProject = projectID
        } catch (error) {
          if (currentProject) await syncSavedPermissions(null, currentProject, state)
          throw error
        }
      }
      await syncSavedPermissions(client, projectID, state)
    } catch {
      console.warn("MUAGBA: не удалось обновить личный список разрешений")
    }
  }
  void refresh()
  const off = [
    data.on("server.connected", () => { pending.clear(); void refresh() }),
    data.on("permission.asked", ({data: request}) => {
      pending.set(request.id, request.sessionID)
      // Also reconcile revocations made since the previous answer.
      void refresh(request.sessionID)
    }),
    data.on("permission.replied", ({data: reply}) => {
      const session = pending.get(reply.requestID)
      if (session && session !== reply.sessionID) return
      pending.delete(reply.requestID)
      if (reply.reply === "always") void refresh(reply.sessionID)
    }),
  ]
  return () => off.forEach(stop => stop())
}
