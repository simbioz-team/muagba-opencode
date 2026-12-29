// Preview only. Run from the repository root, review before installing
// as .muagba/permissions/roles/build.yaml. Never overwrite an existing role.
import {readFileSync} from "node:fs"
import {createHash} from "node:crypto"
import {readPermissionRules} from "../../src/permissions-config.ts"

const text = readFileSync(new URL("../../opencode.jsonc", import.meta.url), "utf8")
if (createHash("sha256").update(text).digest("hex") !== "ef3794a60c0a497d0e189e131c4d4607be6c5fe68fb87656bae5a3fe47c17ca5")
  throw new Error("Состав правил изменён. Сверьте его с согласованным набором T-2683.")
const config = readPermissionRules(text)
if (!config) throw new Error("Не удалось прочитать правила проекта")
// Setup is a daytime build fallback. A role grant would also apply at night.
const allow = config.filter(rule => rule.effect === "allow" &&
  !["narta-agent_*", "muagba_setup_configuration"].includes(rule.action))
  .map(({action,resource}) => ({[action]: resource}))
console.log("version: 1\nallow:")
for (const rule of allow) console.log("  - " + JSON.stringify(rule))
