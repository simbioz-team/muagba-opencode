// Проверка вызова проектной политики веток (src/policy.ts) на образце из
// каркаса: allow для ветки фичи, независимые решения для составной
// команды. Запуск: node scripts/tests/policy.test.mjs
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { branchStage, environmentNames, evaluateBranchPolicy, inheritsShell, onlyShellFallback, shellParts, timeoutCommand } from "../../src/policy.ts"

const policyPath = fileURLToPath(new URL("../../template/.opencode/hooks/branch_policy.py", import.meta.url))
const dir = mkdtempSync(join(tmpdir(), "muagba-policy-"))
const defaults = [{action:"*",resource:"*",effect:"allow"},{action:"*",resource:"*",effect:"ask"}]
const unit = "PYTHONPATH=src python3 -m unittest test_example"
const allowed = [...defaults,{action:"shell",resource:"python3 *",effect:"allow"}]
const inner = unit.slice(unit.indexOf(" ")+1)
assert.ok(inheritsShell(unit,inner,allowed))
assert.ok(!inheritsShell(unit,inner,defaults))
for (const resource of ["python? -m *","PYTHONPATH=*","python3 *"])
  for (const effect of ["ask","deny"]) assert.ok(!inheritsShell(unit,inner,[...allowed,{action:"shell",resource,effect}]))
assert.deepEqual(environmentNames("env PYTHONPATH=private REAL_TESTS=1 python3 -c 'KEY=value'"),["PYTHONPATH","REAL_TESTS"])
assert.ok(onlyShellFallback(unit,defaults))
assert.ok(!onlyShellFallback(unit,[]))
for (const resource of ["*","PYTHONPATH=*","PYTHONPATH=sr? *",unit+" *"])
  for (const effect of ["ask","deny"]) assert.ok(!onlyShellFallback(unit,[...defaults,{action:"shell",resource,effect}]))
const add = "git -C ../task add src/{app/{a,b},tests/c}.py"
assert.deepEqual(shellParts(add),[add])
assert.deepEqual(shellParts(add+" && other"),[add,"other"])
assert.equal(shellParts("git -C ../task add src/{a,$(id)}.py"),null)
execFileSync("git", ["init", "-q"], { cwd: dir })

const decide = async (command) => {
  const result = await evaluateBranchPolicy(policyPath, [command], { cwd: dir })
  return result?.decision ?? null
}

assert.equal(await decide("git push origin feature/x"), "allow", "пуш в ветку фичи")
assert.equal(await decide("git push origin main"), "ask", "пуш в защищённую ветку")
const push = "git push origin feature/x"
assert.equal(timeoutCommand("timeout --foreground -k 5s 3m git status"),"git status")
assert.equal(timeoutCommand("timeout 1 git push origin main"),"git push origin main")
assert.equal(timeoutCommand("timeout 3 timeout 4 git status"),undefined)
assert.equal(timeoutCommand("timeout $TIME git status"),undefined)
const rules = ["git status *","git add *","git commit *","git push *","git push origin main","git diff"]
  .map((resource,i) => ({resource,action:"shell",effect:["allow","allow","allow","ask","deny","ask"][i]}))
const chain = async (resources, coordinator=true) => (await evaluateBranchPolicy(policyPath,resources,{
  cwd:dir,local:(cmd,branch) => branchStage(cmd,branch,rules,cmd.startsWith("git status") || cmd==="git diff",coordinator)
}))?.decision
assert.deepEqual(shellParts(`git commit -m "fix && test" && ${push} 2>&1 | grep 'x|y'`),
  ['git commit -m "fix && test"',`${push} 2>&1`,"grep 'x|y'"])
for (const sep of [" && "," || ","; "," | ","\n"])
  assert.equal(await chain([`git status -sb${sep}${push}`]),"allow")
assert.equal(await chain(["git add .",'git commit -m "fix"',push]),"allow")
assert.equal(await chain([push,"git diff"]),"ask")
assert.equal(await chain([push,"unknown","git push origin main"]),"deny")
assert.equal(await chain(["unknown",push]),"ask")
assert.equal(await chain(["git status -sb",push],false),"ask")
assert.equal(await chain(["cd elsewhere",push]),"ask")
assert.equal(await chain(["git push origin develop"]),"ask")
for (const unsafe of [`${push} >file`,`${push} & touch x`,`echo $(id) && ${push}`,`( ${push} )`,`echo "unterminated`])
  assert.equal(shellParts(unsafe),null)
assert.equal(
  await evaluateBranchPolicy(join(dir, "nope.py"), ["git push"], { cwd: dir }),
  null,
  "без файла политика не действует",
)

rmSync(dir, { recursive: true, force: true })
console.log("policy: проектная политика веток разобрана")
