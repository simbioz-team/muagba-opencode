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

test("read-only agent tools and exact diagnostics do not grant writes or arbitrary flags",()=>{
  assert.equal(shellRule("diff -u .env.example .env",rules).effect,"ask")
  for (const action of ["describe_kind","goal_tree","search_tasks","get_task",
    "allowed_statuses","task_history","read_project","read_question"]) {
    assert.equal(match("narta-agent_"+action,"*").effect,"allow")
    assert.equal(match("narta_"+action,"*").effect,"ask")
  }
  for (const action of ["narta-agent_update_task","narta-agent_confirm_criteria","narta-agent_get_task_extra",
    "narta_confirm_criteria","opencode_worktree_remove","muagba_run"])
    assert.equal(match(action,"*").effect,"ask")
  for (const command of ["date -Is","opencode --version",".venv/bin/python --version",
    "gh api user --jq '.login'","gh api rate_limit --jq .rate.remaining"]) {
    assert.equal(match("shell",command).effect,"allow")
    assert.equal(match("shell",command+" --method POST").effect,"ask")
  }
})

test("partial update cannot install a diagnostic with unrestricted extra arguments",()=>{
  const prior=rules.filter(rule=>!rule.resource.startsWith("date -Is "))
  const text=JSON.stringify({permissions:prior})
  const {array}=permissionDocument(text)
  const hash=createHash("sha256").update(text.slice(array.start,array.end)).digest("hex")
  const plan=jsonRows(text,supply.template,hash,prior,new Set())
  assert.throws(()=>plan.render(row=>row.after==="allow"),/дополнительных аргументов/)
  assert.deepEqual(readPermissionRules(plan.render(()=>true)),rules)
})

test("a later project ask cannot become a diagnostic grant shadowing its argument guard",()=>{
  const prior=rules.filter(rule=>!rule.resource.startsWith("date -Is "))
  const local={action:"shell",resource:"date -Is *",effect:"ask"}
  const text=renderPermissions(JSON.stringify({permissions:[local]}),prior,[])
  const {prefix,suffix}=permissionBlocks(prior,[local],[],"\n")
  const hash=createHash("sha256").update(prefix+"\n"+suffix).digest("hex")
  const plan=jsonRows(text,supply.template,hash,prior,new Set())
  for(const pick of [()=>true,row=>row.after==="allow"]) {
    const updated=readPermissionRules(plan.render(pick))
    for (const command of ["date -Is","date -Is -s tomorrow"])
      assert.equal(shellRule(command,updated).effect,"ask")
  }
})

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
      assert.equal(match(action,resource)?.effect,"allow",pattern)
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

test("native fallback covers new actions, programs and unfamiliar subcommands",()=>{
  for(const [action,resource] of [["shell","newcli inspect"],["shell","git version"],
    ["shell","opencode api get /api/session"],["fixture_get","*"]])
    assert.deepEqual(match(action,resource),{action:"*",resource:"*",effect:"ask"})
})
