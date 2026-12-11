// Проверка вызова проектной политики веток (src/policy.ts) на образце из
// каркаса: allow для ветки фичи, ask для защищённой, deny для составной
// команды. Запуск: node scripts/tests/policy.test.mjs
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { evaluateBranchPolicy } from "../../src/policy.ts"

const policyPath = fileURLToPath(new URL("../../template/.opencode/hooks/branch_policy.py", import.meta.url))
const dir = mkdtempSync(join(tmpdir(), "muagba-policy-"))
execFileSync("git", ["init", "-q"], { cwd: dir })

const decide = async (command) => {
  const result = await evaluateBranchPolicy(policyPath, [command], { cwd: dir })
  return result?.decision ?? null
}

assert.equal(await decide("git push origin feature/x"), "allow", "пуш в ветку фичи")
assert.equal(await decide("git push origin main"), "ask", "пуш в защищённую ветку")
assert.equal(await decide("git push origin feature/x && rm -rf build"), "deny", "составная команда")
assert.equal(
  await evaluateBranchPolicy(join(dir, "nope.py"), ["git push"], { cwd: dir }),
  null,
  "без файла политика не действует",
)

rmSync(dir, { recursive: true, force: true })
console.log("policy: проектная политика веток разобрана")
