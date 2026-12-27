import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { parse, stringify } from "yaml"

const repo = resolve(import.meta.dirname, "../..")
const policy = {version: 1, profiles: []}

// Each import sees its own complete distribution, not configuration from cwd.
function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), "legacy-shell-"))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  cpSync(join(repo,"src"), join(dir,"src"), {recursive:true})
  symlinkSync(join(repo,"node_modules"), join(dir,"node_modules"), "dir")
  for (const [file, change] of Object.entries(changes)) {
    const path = join(dir, "src/permissions/legacy", file+".yaml")
    const doc = parse(readFileSync(path,"utf8"))
    change(doc)
    writeFileSync(path, stringify(doc))
  }
  return name => import(join(dir,"src",name+".ts"))
}

for (const changed of [false,true]) test(`V1: shipped overrides=${changed}`, async t => {
  const load = fixture(t, changed ? {
    policy(p) {
      p.owner = "lead"
      p.reviewers.push("observer")
      p.access.mergeTree = "none"
      p.access.dockerWrite = "owner"
    },
    shell(p) {
      p.builtinReaders = ["navigator"]
      p.dayExceptions = []
      p.secretExceptions = [".env.sample"]
      p.patterns.stageCommit.source = "^git commit -m approved$"
      p.diagnostics.push({source:"^free --fixture$"})
    },
    routine(p) { p.writes.push("fixture write") },
  } : {})
  const {inspectionCommand, needsApproval, roleRules, readers} = await load("permissions")
  const {branchStage} = await load("policy")
  const {createPermissionHooks} = await load("permission-hooks")
  const {isRoutineShell} = await load("routine-shell")
  const hooks = createPermissionHooks({}, {
    root:tmpdir(), main:tmpdir(), pluginRoot:repo, permissions:policy, invalidPolicy:()=>false, nightMode:()=>false,
    compiledPermissions:()=>false, logEvent:()=>{}, sessionAgent:()=>"observer",
  })
  const ids = []
  hooks.applyBuiltinRoles({update:id=>ids.push(id)}, new Map())
  assert.deepEqual(ids, changed ? ["lead","navigator"] : ["build","general","explore","plan"])
  assert.equal(readers.has("observer"),changed)
  async function evaluate(action,resource) {
    const event = {action,resources:[resource],effect:"allow"}
    await hooks.evaluate(event)
    return event.effect
  }
  assert.equal(await evaluate("edit","a"),changed ? "deny":"allow")
  assert.equal(await evaluate("read","x\\.env"),"deny")
  assert.equal(await evaluate("read",".env.example"),changed ? "deny":"allow")
  assert.equal(await evaluate("read",".env.sample"),changed ? "allow":"deny")
  assert.equal(inspectionCommand("cat .env.sample",repo),changed)
  assert.equal(inspectionCommand("cat .env.example",repo),!changed)
  assert.equal(inspectionCommand("cat .env.sample.extra",repo),false)
  assert.equal(needsApproval(policy,"implementer","node index.js",repo,false),changed)
  assert.equal(needsApproval(policy,"implementer","node index.js",repo,true),true)
  assert.equal(isRoutineShell("fixture write",true),changed)
  assert.equal(isRoutineShell("fixture write",false),false)
  assert.equal(needsApproval(policy,"reviewer","free --fixture",repo,true),!changed)
  const merge = "git merge-tree --write-tree --name-only HEAD feature/test"
  assert.equal(needsApproval(policy,"implementer",merge,repo,true),changed)
  assert.equal(needsApproval(policy,"reviewer",merge,repo,true),true)
  const profile = {version:1,profiles:[{roles:["implementer"],docker:["exec"]}]}
  assert.equal(roleRules(profile,"implementer",repo).some(r=>r.resource==="docker exec *"),!changed)
  assert.equal(needsApproval(profile,"implementer","docker exec app id",repo,false),changed)
  const local = effect => branchStage("git commit -m sample",undefined,
    [{action:"shell",resource:"*",effect}],false,true,true)
  assert.equal(local("allow"),changed ? "ask":"allow")
  assert.equal(local("deny"),"deny")
})

test("V1: malformed grants do not fall back to defaults", async t => {
  await assert.rejects(fixture(t,{shell:p=>{p.patterns.uv.source="["}})("permissions"),/patterns\/uv/)
  await assert.rejects(fixture(t,{shell:p=>{p.patterns.lsRemote.source="^git ls-remote$"}})("permissions"),/captures/)
  await assert.rejects(fixture(t,{policy:p=>{delete p.access.publication}})("permissions"),/publication/)
  await assert.rejects(fixture(t,{policy:p=>{p.owner="reviewer"}})("permissions"),/inconsistent/)
  await assert.rejects(fixture(t,{routine:p=>p.common.push(p.writes[0])})("routine-shell"),/conflicting/)
})
