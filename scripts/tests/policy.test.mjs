// Проверка вызова проектной политики веток (src/policy.ts) на образце из
// каркаса: allow для ветки фичи, независимые решения для составной
// команды. Запуск: node scripts/tests/policy.test.mjs
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { branchStage, environmentNames, evaluateBranchPolicy, inheritedPushWorktree, inheritsShell, onlyShellFallback, shellParts, simpleFeaturePush, timeoutCommand } from "../../src/policy.ts"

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
const git = (cwd,...args) => execFileSync("git",["-C",cwd,...args],{stdio:"pipe"})
const remote = join(dir,"origin.git")
git(dir,"init","--bare","-q",remote)
git(dir,"remote","add","origin",remote)
git(dir,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","fixture","--allow-empty")
git(dir,"branch","feature/x")

const decide = async (command) => {
  const result = await evaluateBranchPolicy(policyPath, [command], { cwd: dir })
  return result?.decision ?? null
}

assert.equal(await decide("git push origin feature/x"), null, "проект не задал правила")
const branchRules = JSON.parse(readFileSync(new URL("../../template/.opencode/branch-rules.json", import.meta.url)))
branchRules.protected = ["stable","integration"]
branchRules.delivery.base = "integration"
mkdirSync(join(dir,".opencode"))
writeFileSync(join(dir,".opencode/branch-rules.json"),JSON.stringify(branchRules))
assert.equal(await decide("git push origin feature/x"), "allow")
assert.equal(await decide("git push origin stable"), "deny")
assert.equal(await decide("git push origin feature/x:refs/heads/integration"), "deny")
git(dir,"config","remote.origin.push","refs/heads/feature/x:refs/heads/stable")
assert.equal(await decide("git push"), "deny", "защищённое назначение из настроек Git")
git(dir,"config","--unset","remote.origin.push")
assert.equal(await decide("gh pr create --head feature/x --base integration"), "allow")
assert.equal(await decide("gh pr create --head feature/x --base develop"), "ask")
const push = "git push origin feature/x"
assert.equal(timeoutCommand("timeout --foreground -k 5s 3m git status"),"git status")
assert.equal(timeoutCommand("timeout 1 git push origin main"),"git push origin main")
assert.equal(timeoutCommand("timeout 3 timeout 4 git status"),undefined)
assert.equal(timeoutCommand("timeout $TIME git status"),undefined)
const rules = ["git status *","git add *","git commit *","git push *","git push origin main","git diff"]
  .map((resource,i) => ({resource,action:"shell",effect:["allow","allow","allow","ask","deny","ask"][i]}))
const chain = async (resources, coordinator=true) => (await evaluateBranchPolicy(policyPath,resources,{
  cwd:dir,local:(cmd,branch) => branchStage(cmd,branch,rules,cmd.startsWith("git status") || cmd==="git diff",coordinator,true)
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

const worktrees = join(dir,".opencode/worktrees")
const checkout = join(worktrees,"feature")
const feature = "git push -u origin feature/example"
mkdirSync(worktrees,{recursive:true})
git(dir,"worktree","add","-qb","feature/example",checkout)
assert.equal((await evaluateBranchPolicy(policyPath,["git push origin stable"],{cwd:checkout,protectedPushOnly:true}))?.decision,"deny")
assert.equal(await evaluateBranchPolicy(policyPath,["gh pr create --head feature/x --base integration"],
  {cwd:checkout,protectedPushOnly:true}),null)
assert.equal(inheritedPushWorktree(dir,checkout,policyPath),true)
assert.equal((await evaluateBranchPolicy(policyPath,[feature],{
  cwd:checkout,local:(command,decision)=>branchStage(command,decision,rules,false,true,true),
}))?.decision,"allow")
for (const command of ["git push origin main","git push origin develop","git push --force origin feature/example",
  "git push origin feature/example:main","git push other feature/example",feature+" && git status"])
  assert.equal(simpleFeaturePush(command),false,command)
for (const effect of ["ask","deny"]) {
  const override = {action:"shell",resource:"git push -u origin feature/exam?le",effect}
  assert.equal(branchStage(feature,"allow",[...rules,override],false,true,true),effect)
  assert.equal(branchStage(feature,"allow",[...defaults,override],false,true,true),effect)
}
assert.equal(branchStage(feature,"ask",rules,false,true,true),"ask")
assert.equal(branchStage(feature,"allow",rules,false,false,true),"ask")
for (const command of [feature,"gh pr create --head feature/example --base develop","gh pr merge 42 --merge"]) {
  assert.equal(branchStage(command,"allow",defaults,false,true,true),"allow")
  assert.equal(branchStage(command,"allow",defaults,false,true,false),"ask")
  assert.equal(branchStage(command,undefined,defaults,false,true,true),"ask")
  assert.equal(branchStage(command,"deny",defaults,false,true,true),"deny")
}
for (const command of ["git push origin main","git push origin develop","git push --force origin feature/example","git tag v1.2.3"])
  assert.equal(branchStage(command,"allow",defaults,false,true,true),"ask")
git(checkout,"config","extensions.worktreeConfig","true")
git(checkout,"config","--worktree","remote.origin.pushurl",join(dir,"different.git"))
assert.equal(inheritedPushWorktree(dir,checkout,policyPath),false,"другой origin")
git(checkout,"config","--worktree","--unset","remote.origin.pushurl")
assert.equal(inheritedPushWorktree(dir,checkout,policyPath),true)
const localHook = join(checkout,".opencode/hooks/branch_policy.py")
mkdirSync(dirname(localHook),{recursive:true})
copyFileSync(policyPath,localHook)
assert.equal(inheritedPushWorktree(dir,checkout,policyPath),true,"совпадающая политика")
writeFileSync(localHook,"# different policy")
assert.equal(inheritedPushWorktree(dir,checkout,policyPath),false,"другая политика")
copyFileSync(policyPath,localHook)
const overrideConfig = join(worktrees,"opencode.jsonc")
writeFileSync(overrideConfig,'{"permissions":[{"action":"shell","resource":"git push *","effect":"deny"}]}')
assert.equal(inheritedPushWorktree(dir,checkout,policyPath),false,"локальный конфиг в цепочке каталогов")
rmSync(overrideConfig)
const alias = join(worktrees,"alias")
symlinkSync(checkout,alias)
assert.equal(inheritedPushWorktree(dir,alias,policyPath),false,"симлинк")
const other = join(worktrees,"other")
git(dir,"init","-q",other)
assert.equal(inheritedPushWorktree(dir,other,policyPath),false,"посторонний репозиторий")
assert.equal(inheritedPushWorktree(dir,worktrees,policyPath),false,"каталог внутри основного checkout")

rmSync(dir, { recursive: true, force: true })
console.log("policy: проектная политика веток разобрана")
