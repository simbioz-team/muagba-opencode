import assert from "node:assert/strict"
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {applyProfile, loadProjectPolicy, profileEffect} from "../../src/permissions/project-policy.ts"
import {registerProjectPermissions} from "../../src/project-permission-hooks.ts"
import {operationChecks} from "../../src/permissions/operation-checks.ts"

test("imported profiles and native V2 profiles enforce the same role and launcher boundaries",async t=>{
  const root=mkdtempSync(join(tmpdir(),"v2-hooks-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,".opencode"))
  const pluginRoot=join(import.meta.dirname,"../..")
  const profiles=[{roles:["build"],checks:["./check"],tools:["fixture_update"],docker:["logs","exec"],
    chmod:true,checkArgs:true}]
  for (const config of [{version:1,profiles},{version:2,profiles,allow:[],ask:[],deny:["fixture_update"]}]) {
    writeFileSync(join(root,"check"),"original")
    writeFileSync(join(root,".opencode/permissions.json"),JSON.stringify(config))
    const policy=loadProjectPolicy(root)
    const deny={action:"fixture_update",resource:"*",effect:"deny"}
    const agent={permissions:[{action:"*",resource:"*",effect:"allow"},deny]}
    applyProfile({update:(id,fn)=>fn(id==="build"?agent:{})},policy,root,["reviewer"])
    assert.equal(agent.permissions.at(-1),deny)
    assert.ok(!agent.permissions.some(r=>r.action==="*" && r.effect==="ask"))
    const hooks={},hook=(name,fn)=>{hooks[name]=fn}
    await registerProjectPermissions({tool:{hook},shell:{hook},session:{hook},
      permission:{hook,assert:assert.fail}}, {root,main:root,pluginRoot,policy,
      night:()=>false,defer:assert.fail,checks:operationChecks(pluginRoot,root)})
    const before=(agent,tool,input)=>hooks["execute.before"]({sessionID:"s",agent,tool,input})
    await before("build","shell",{command:"./check"})
    await assert.rejects(before("reviewer","shell",{command:"./check"}),/роли/)
    await assert.rejects(before("reviewer","write",{path:"ordinary.txt"}),/роли/)
    const request={sessionID:"s",agent:"build",action:"fixture_update",resources:["*"],effect:"allow"}
    await hooks.evaluate(request)
    assert.equal(request.effect,config.version===2?"deny":"allow")
    writeFileSync(join(root,"check"),"changed")
    await assert.rejects(before("build","shell",{command:"./check"}),/запускател|роли/)
  }
})

test("one V2 policy for fresh projects and imported role grants", t=>{
  const root=mkdtempSync(join(tmpdir(),"policy-v2-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,".opencode"))
  const file=join(root,".opencode/permissions.json")
  assert.equal(loadProjectPolicy(root).version,2)
  const profiles=[{roles:["build"],tools:["fixture_update"],skills:["release"],checks:["./check"]}]
  writeFileSync(join(root,"check"),"original")
  for (const config of [{version:1,profiles},{version:2,allow:[],ask:[],deny:[],profiles}]) {
    const raw=JSON.stringify(config)
    writeFileSync(file,raw)
    const policy=loadProjectPolicy(root)
    assert.equal(policy.version,2)
    assert.deepEqual(policy.allow,[])
    assert.equal(profileEffect(policy,"build","fixture_update",["*"],root,false),"allow")
    assert.equal(profileEffect(policy,"build","skill",["release"],root,false),"allow")
    assert.equal(profileEffect(policy,"build","skill",["other"],root,false),undefined)
    assert.notEqual(profileEffect(policy,"reviewer","fixture_update",["*"],root,false),"allow")
    assert.equal(profileEffect(policy,"reviewer","edit",["a"],root,false),"deny")
    assert.equal(profileEffect(policy,"build","shell",["./check"],root,false),"allow")
    writeFileSync(join(root,"check"),"changed")
    assert.notEqual(profileEffect(policy,"build","shell",["./check"],root,false),"allow")
    writeFileSync(join(root,"check"),"original")
    assert.equal(readFileSync(file,"utf8"),raw)
  }
  for (const value of [null,{}, {version:3},{version:1,profiles:[{roles:["unknown"]}]},
    {version:1,profiles:[],deny:["fixture_update"]}]) {
    writeFileSync(file,JSON.stringify(value))
    assert.throws(()=>loadProjectPolicy(root))
  }
})
