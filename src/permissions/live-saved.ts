import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { ruleMatches } from "../night.ts"
import { shellParts } from "../policy.ts"
import { unlisted, portableConsent } from "./unlisted.ts"
import { syncProjectRules } from "./saved.ts"
import type { PermissionSavedInfo } from "@opencode/client"

// PermissionDomain in 2.6.7 lacks saved.list. Consult the current service
// directly, never a project URL or a possibly stale MUAGBA snapshot.
export async function savedByService(projectID: string | undefined, action: string, resources: string[]) {
  if (!projectID || !resources.length) return false
  try {
    const path = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "opencode/service.json")
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid!() || stat.mode & 0o077 || realpathSync(path) !== path) return false
    const registration = JSON.parse(readFileSync(path,"utf8"))
    if (registration.pid !== process.pid || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(registration.url) ||
        typeof registration.password !== "string" || !registration.password) return false
    const url = new URL("/api/permission/saved", registration.url)
    url.searchParams.set("projectID", projectID)
    const list = async () => {
      const response = await fetch(url, {redirect:"error", signal:AbortSignal.timeout(1500),
        headers:{authorization:`Basic ${Buffer.from("opencode:"+registration.password).toString("base64")}`}})
      if (!response.ok) throw Error("Permission service unavailable")
      const {data} = await response.json() as {data:PermissionSavedInfo[]}
      return data.filter(rule => rule.projectID === projectID)
    }
    // Use only the configuration refreshed by this request. A stale copy must
    // never restore a permission revoked through OpenCode.
    const rules = action === unlisted ? await syncProjectRules(projectID,list) : await list()
    if (!rules) return false
    return resources.every(resource => {
      if (action === "shell" && shellParts(resource)?.length !== 1) return false
      return rules.some(rule => rule.action === action &&
        typeof rule.resource === "string" && (action !== unlisted || portableConsent(rule.resource)) &&
        (ruleMatches(rule.resource, resource) ||
          ((action === "shell" || action === unlisted) && rule.resource === `${resource} *`)))
    })
  } catch { return false }
}
