import {test} from "node:test"
import assert from "node:assert/strict"
import {readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import {permissionSupply,resetPlan,updatePlan} from "../../src/permissions/update.ts"
import {loadProjectPolicy} from "../../src/permissions/project-policy.ts"
import {loadLayers} from "../../src/permissions/layers.ts"
import {permissionBlocks,permissionDocument,readPermissionRules,renderPermissions} from "../../src/permissions-config.ts"
import {permissionMatches,shellRule} from "../../src/policy.ts"
import {createHash} from "node:crypto"
import {jsonRows} from "../../src/permissions/update-jsonc.ts"
import {subjectKey} from "../../src/permissions/update-rows.ts"
import {fallbackConsent,portableConsent} from "../../src/permissions/unlisted.ts"
import {parse} from "yaml"

const repo=resolve(import.meta.dirname,"../..")
const supply=permissionSupply(repo,[])
const rules=readPermissionRules(supply.template)

test("explicit reset replaces custom decisions, checks freshness, repeats and rolls back",t=>{
  const tmp=mkdtempSync(join(tmpdir(),"reset-"))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const state=process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME=join(tmp,"state")
  t.after(()=>{if (state===undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME=state})
  const root=join(tmp,"project")
  mkdirSync(join(root,".opencode"),{recursive:true})
  const file=join(root,"opencode.jsonc")
  const legacy=join(root,".opencode/permissions.json")
  const old='{"version":1,"profiles":[]}'
  const text=`{ // retain
    "agents":{"build":{"model":"a","permissions":[{"action":"edit","resource":"*","effect":"deny"}]}},
    "permissions":[{"action":"shell","resource":"old","effect":"allow"}],
    "mcp":{"servers":{}},}`
  writeFileSync(file,text)
  writeFileSync(legacy,old)
  const stale=resetPlan(root,supply)
  writeFileSync(legacy,old+" ")
  assert.throws(()=>stale.apply(),/изменён/)
  assert.equal(readFileSync(file,"utf8"),text)
  resetPlan(root,supply).apply()
  const installed=readFileSync(file,"utf8")
  assert.ok(installed.includes("// retain"))
  assert.deepEqual(permissionDocument(installed).value.agents.build,{model:"a",permissions:[]})
  assert.deepEqual(readPermissionRules(installed),rules)
  assert.deepEqual(loadProjectPolicy(root),{version:2,allow:[],ask:[],deny:[]})
  assert.equal(loadLayers(root,"day").decide("shell","git status","build").effect,"allow")
  assert.deepEqual(resetPlan(root,supply).report,[])
  assert.equal(updatePlan(root,supply).pending,false)
  updatePlan(root,supply,true).apply()
  assert.equal(readFileSync(file,"utf8"),text)
  assert.equal(readFileSync(legacy,"utf8"),old+" ")
  writeFileSync(file,'{"plugins":[]}')
  resetPlan(root,supply,true).apply()
  assert.deepEqual(readPermissionRules(readFileSync(file,"utf8")),rules)
  assert.equal(readFileSync(legacy,"utf8"),old+" ")
})
const match=(action,value)=>rules.findLast(rule=>permissionMatches(rule.action,action) &&
  permissionMatches(rule.resource,value,true))

test("upgrading a plain or generated release veto leaves listing available",()=>{
  const prior=[rules[0],{action:"shell",resource:"gh release *",effect:"deny"}]
  const {prefix,suffix}=permissionBlocks(prior,[],[],"\n")
  const plain=JSON.stringify({permissions:prior})
  const {array}=permissionDocument(plain)
  const remove=new Set(supply.remove.map(({shell})=>subjectKey({action:"shell",resource:shell})))
  for (const [text,managed] of [[plain,plain.slice(array.start,array.end)],
    [renderPermissions('{"permissions":[]}',prior,[]),prefix+"\n"+suffix]]) {
    const plan=jsonRows(text,supply.template,createHash("sha256").update(managed).digest("hex"),prior,remove)
    const next=readPermissionRules(plan.render(()=>true))
    for (const verb of ["list","view"]) assert.equal(shellRule(`gh release ${verb} v1`,next).effect,"allow")
    assert.equal(shellRule("gh release create v1",next).effect,"ask")
    assert.equal(shellRule("gh release create v1",readPermissionRules(plan.render(()=>false))).effect,"deny")
  }
})

test("each native restriction has a rationale, a triggering case and a permitted neighbour",()=>{
  const doc=readFileSync(join(repo,"docs/reference/base-permissions.md"),"utf8")
  const remaining=new Set(rules.filter(r=>r.effect!=="allow"))
  for (const effect of ["ask","deny"]) {
    const section=doc.split("### "+effect+"\n")[1].split("\n#")[0]
    for (const [,pattern,why,blocked,allowed] of section.matchAll(/^\| `([^`]+)` \| (.+?) \| `([^`]+)` \| `([^`]+)` \|$/gm)) {
      const action=pattern==="external_directory *"?"external_directory":effect==="deny"&&!pattern.startsWith("git ")?"read":"shell"
      const rule=match(action,blocked)
      assert.equal(rule?.resource,action==="external_directory"?"*":pattern,blocked)
      assert.equal(rule.effect,effect,blocked)
      assert.ok(remaining.delete(rule),blocked)
      assert.ok(why.length>25,pattern)
      assert.equal(match(action==="external_directory"?"read":action,allowed)?.effect,"allow",allowed)
    }
  }
  assert.deepEqual([...remaining],[])
  for (const rule of rules.filter(r=>r.action==="shell")) assert.ok(rule.resource.includes("*"),rule.resource)
})

test("installed base and coordinator policy cover ordinary work and preserve project restrictions",t=>{
  const root=mkdtempSync(join(tmpdir(),"base-policy-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const project=join(root,".muagba/permissions")
  mkdirSync(project,{recursive:true})
  const defaults=join(root,".muagba/defaults/permissions")
  mkdirSync(join(defaults,"roles"),{recursive:true})
  for (const key of ["base","roles/build"]) writeFileSync(join(defaults,key+".yaml"),supply.layers.get(key))
  writeFileSync(join(project,"base.yaml"),'version: 1\ndeny: [{shell: "git push origin frozen"}]\n')
  const layers=loadLayers(root,"day")
  for (const key of ["base","roles/build"]) {
    for (const rule of parse(supply.layers.get(key)).allow) {
      const [[action,pattern]]=Object.entries(rule)
      const resource=pattern.replaceAll("*","fixture")
      const result=layers.decide(action,resource,"build")
      assert.equal(result.effect,"allow",pattern)
      assert.equal(result.source,`.muagba/defaults/permissions/${key}.yaml`,pattern)
    }
  }
  for (const cmd of ["git status","git grep word","git add src","git commit -m work","git push origin work",
    "gh pr create --fill","gh pr checks 4","node --test a","uv run --directory api pytest tests"]) {
    assert.equal(layers.decide("shell",cmd,"build").effect,"allow",cmd)
    assert.equal(match("shell",cmd).effect,"allow",cmd)
  }
  assert.equal(layers.decide("shell","git push origin frozen","build").effect,"deny")
  assert.equal(layers.decide("shell","git commit -m work","researcher").effect,"ask")
  assert.equal(layers.decide("shell","newcli inspect","build").effect,"ask")
})

test("fallback approval is scoped to an unlisted program or a single tool",()=>{
  for (const cmd of ["git reset --hard","./local inspect","newcli a && other", "newcli $(other)","* test"])
    assert.equal(fallbackConsent("shell",cmd,rules),undefined,cmd)
  assert.equal(fallbackConsent("shell","newcli inspect secret",rules).pattern,"shell:newcli *")
  assert.equal(fallbackConsent("fixture_get",undefined,rules).pattern,"tool:fixture_get")
  for (const v of ["shell:*","shell:a secret *","tool:*","tool:edit\n"]) assert.equal(portableConsent(v),false)
})
