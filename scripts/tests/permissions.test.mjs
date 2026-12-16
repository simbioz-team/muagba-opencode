import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadPolicy, roleRules, inspectionCommand, checkCommand, mergeRules, needsApproval, nightGrant, verifyInvocation } from "../../src/permissions.ts"

const root = mkdtempSync(join(tmpdir(),"muagba-permissions-"))
try {
  const file = join(root,".opencode/permissions.json")
  mkdirSync(join(root,".opencode"))
  assert.equal(loadPolicy(root),undefined)
  const profile = {roles:["reviewer"],checks:["./.opencode/check.sh"],skills:["docsys-doc-system"],tools:["narta_get_task"]}
  const save = () => writeFileSync(file, JSON.stringify({version:1,profiles:[profile]}))
  save()
  const launcher = join(root,".opencode/check.sh")
  writeFileSync(launcher,"approved")
  const policy = loadPolicy(root)
  assert.ok(checkCommand(policy,"reviewer","./.opencode/check.sh",root))
  assert.ok(!checkCommand(policy,"architect","./.opencode/check.sh",root))
  assert.ok(!checkCommand(policy,"reviewer","./.opencode/check.sh --write",root))
  assert.ok(!checkCommand(policy,"reviewer","./.opencode/check.sh",root,tmpdir()))
  verifyInvocation(policy,"./.opencode/check.sh",root,root)
  assert.throws(() => verifyInvocation(policy,"pwd && ./.opencode/check.sh",root,join(root,"sub")))
  assert.throws(() => verifyInvocation(policy,"cd sub && ./.opencode/check.sh",root,root))
  writeFileSync(launcher,"changed")
  assert.ok(!checkCommand(policy,"reviewer","./.opencode/check.sh",root))
  assert.ok(needsApproval(policy,"implementer","npm publish",root,true))
  assert.ok(nightGrant(policy,"reviewer","narta_get_task",["*"],root))
  assert.ok(!nightGrant(policy,"reviewer","narta_update_task",["*"],root))
  assert.ok(!nightGrant(policy,"reviewer","skill",["docsys-doc-system","other"],root))
  const exceptions = [{action:"shell",resource:"*",effect:"ask"},
    {action:"shell",resource:"git status",effect:"allow"}]
  assert.deepEqual(mergeRules(policy,"reviewer",root,exceptions).slice(-2),exceptions)
  const reviewer = roleRules(policy,"reviewer",root)
  assert.ok(reviewer.some(r => r.action === "edit" && r.effect === "deny"))
  assert.ok(reviewer.some(r => r.action === "narta_get_task" && r.effect === "allow"))
  assert.ok(!roleRules(policy,"architect",root).some(r => r.action === "narta_get_task"))
  symlinkSync(tmpdir(),join(root,"outside"))
  writeFileSync(join(root,"test.md"),"test")
  for (const command of ["git status --short", "git -C . diff --stat", "git log --oneline -5",
    "git diff --check d77cec7f9..adafc43bd", "git diff -U0 bb7ee821e^..bb7ee821e -- specs/036-agent-link/spec.md",
    "git status --short --branch", "git status --porcelain=v1 -uno", "git status --short --untracked-files=all",
    "git show b0b02400a:specs/036-agent-link/spec.md", "git show -s --format=%B HEAD",
    "git ls-files '*openapi*' '*generated*'", "git ls-tree 193b32953^ backend/app",
    "git diff 193b32953^ 193b32953 --unified=0 -- backend/tests", "git log --format='%h %p %s' --stat -n 4 HEAD",
    "git log -8 --oneline -G 'да, весь список|глоссарий.*после' -- docs/product/glossary.md",
    "git branch --show-current","gh release view v0.4.0","docker compose config --services",
    "sed -n '1,5p' test.md","find . -type f","ls -la","cat test.md"])
    assert.ok(inspectionCommand(command,root),command)
  for (const command of ["git -C outside status","git push","git log --output=x","git diff --ext-diff",
    "git diff A..B -- ../outside", "git show HEAD:../../secret", "git diff HEAD^ --output=out",
    "git show HEAD:.env", "git log --format='%B' | sh", "git diff --no-index /a /b",
    "git branch --list -D","find . -delete","rg --pre=sh","sed -n '1w foo' test.md","sort -o foo",
    "cat .env","cat outside","cat /etc/passwd","ls && touch x","ls $(pwd)","docker compose run db",
    "gh release create v1","git status > file","git status\nid"])
    assert.ok(!inspectionCommand(command,root),command)
  profile.checks = ["./.opencode/heavy-slot -- *"]
  save()
  assert.throws(() => loadPolicy(root),/checks/)
} finally {
  rmSync(root,{recursive:true,force:true})
}
