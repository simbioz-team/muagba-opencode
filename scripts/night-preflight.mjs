import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { projectRoot, readers, writers } from "../src/permissions.ts"
import { loadProjectPolicy } from "../src/permissions/project-policy.ts"
import { projectRuleEffect } from "../src/project-permissions.ts"
import { nightAllowed, nightDenied, denyRules, bashPattern } from "../src/night.ts"

const [, , root, file = join(root,".opencode/night/approved.json")] = process.argv
const main = projectRoot(root)
const deny = [fileURLToPath(new URL("../night/base.json",import.meta.url)),
  ...new Set([root,main].map(dir => join(dir,".opencode/night/settings.json")))]
try {
  const policy = loadProjectPolicy(main)
  const data = JSON.parse(readFileSync(file,"utf8"))
  if (!Array.isArray(data.tasks) || !data.tasks.length ||
      data.tasks.some(t => typeof t !== "string" || !t.trim())) throw Error("нет списка поручений")
  if (data.date !== new Date().toLocaleDateString("sv-SE")) throw Error("дата не сегодняшняя")
  if (denyRules(deny).includes("*")) throw Error("запрещены все shell-команды, проверьте settings.json")
  delete process.env.MUAGBA_NIGHT_APPROVED
  delete process.env.MUAGBA_NIGHT_SHA256
  for (const [i, entry] of data.allow_commands.entries()) {
    const {role,action,resource} = typeof entry === "string"
      ? {role:data.role,action:"shell",resource:bashPattern(entry)} : entry
    if ((!readers.has(role) && !writers.has(role)) || (readers.has(role) && action === "edit") ||
        projectRuleEffect(policy,action) === "deny" ||
        (action === "shell" && projectRuleEffect(policy,action,resource) === "deny") ||
        nightDenied([resource],action,deny) || !nightAllowed(action,[resource],file,role))
      throw Error(`согласование №${i+1} недействительно или запрещено`)
  }
  console.log(`Поручений: ${data.tasks.length}, согласований: ${data.allow_commands.length}, профилей: ${policy.grants?.profiles.length ?? 0}. Проверены формат и ночные запреты; права OpenCode проверяются при вызове.`)
} catch (error) {
  console.error("night-preflight:", error.message)
  process.exitCode = 1
}
