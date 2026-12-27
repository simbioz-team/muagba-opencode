import assert from "node:assert/strict"
import fs from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import test from "node:test"
import {activeTemplate,permissionSupply,updatePlan} from "../../src/permissions/update.ts"
import {registerPermissionUpdate} from "../../src/permissions/update-command.ts"
import {connectionPermissions} from "../../src/permissions/connection-rules.ts"
import {readSafe} from "../../src/permissions/update-store.ts"
import {loadLayers} from "../../src/permissions/layers.ts"

const pluginRoot = resolve(import.meta.dirname,"../..")
function fixture(t) {
  const tmp = fs.mkdtempSync(join(tmpdir(),"update-"))
  const root = join(tmp,"project")
  const old = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = join(tmp,"state")
  t.after(()=>{
    if (old) process.env.XDG_STATE_HOME = old
    else delete process.env.XDG_STATE_HOME
    fs.rmSync(tmp,{recursive:true,force:true})
  })
  const write = (file,text)=>fs.writeFileSync(join(root,file),text)
  fs.mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  fs.mkdirSync(join(root,".muagba/local"))
  write(".muagba/permissions/base.yaml","version: 1\ndeny: [{edit: protected}, {edit: other}]\n")
  write(".muagba/local/permissions.yaml","version: 1\nallow: [{edit: protected}]\n# private-secret\n")
  const supply = permissionSupply(pluginRoot,[])
  write("opencode.jsonc",supply.template)
  return {root,write,supply}
}

test("installed boundaries, both modes, role, personal override, rollback and pause",t=>{
  const {root,supply,write} = fixture(t)
  const next = structuredClone(supply)
  next.template = next.template.replace('"resource": "pwd", "effect": "allow"','"resource": "pwd", "effect": "deny"')
  const pwd = ()=>activeTemplate(root,next.template).find(r=>r.resource==="pwd").effect
  next.layers.set("roles/reviewer","version: 1\ndeny: [{edit: code}]")
  next.layers.set("night","version: 1\ndeny: [{edit: night}]")
  assert.equal(pwd(),"allow")
  const plan = updatePlan(root,next)
  assert.equal(plan.compatible,false)
  assert.equal(readSafe(root,"@state"),null)
  plan.apply(true)
  assert.equal(pwd(),"deny")
  for (const mode of ["day","night"]) {
    const policy = loadLayers(root,mode)
    const decision = policy.decide("edit","protected","reviewer")
    assert.equal(decision.effect,"allow")
    assert.equal(decision.source,".muagba/local/permissions.yaml")
    assert.equal(policy.decide("edit","other","reviewer").effect,"deny")
    assert.equal(policy.decide("edit","code","reviewer").effect,"deny")
    assert.equal(policy.decide("edit","night","build").effect,mode==="night"?"deny":"ask")
  }
  assert.equal(updatePlan(root,next).pending,false)
  updatePlan(root,next,true).apply()
  assert.equal(pwd(),"allow")
  assert.equal(updatePlan(root,next).paused,true)
  assert.match(fs.readFileSync(join(root,".muagba/local/permissions.yaml"),"utf8"),/private-secret/)
  updatePlan(root,next).apply()
  write("opencode.jsonc",next.template+"\n// manual")
  assert.throws(()=>updatePlan(root,next,true).apply(),/Конфликт/)
})

test("MCP changed identity cannot regain allow through rollback; plugin profile grants nothing",t=>{
  const {root} = fixture(t)
  const inventory = url=>connectionPermissions(root,
    [{id:"fixture",source:{type:"package",target:"package",version:"1"},state:{status:"active"}}],
    [{name:"db",status:{status:"connected"}}],new Map([["db",{type:"remote",url}]]))
  // Reproduce the 0.7.2 supply, including its explicit empty rule list.
  const supply = url=>permissionSupply(pluginRoot,inventory(url).connections.map(c=>({...c,canAllow:false})))
  const effect = url=>inventory(url).decision("db_list",["*"]).effect
  assert.equal(effect("old"),"allow")
  const p = updatePlan(root,supply("old"))
  assert.ok(p.diff.some(line=>line.includes("allow → ask")))
  assert.equal(p.compatible,false)
  p.apply(true)
  assert.equal(effect("new"),"ask")
  assert.equal(inventory("new").decision("fixture_run",["*"]),undefined)
  assert.equal(updatePlan(root,supply("new")).compatible,false)
  assert.ok(updatePlan(root,supply("new")).diff.some(line=>line.includes("ask → ask")))
  assert.throws(()=>updatePlan(root,supply("new"),true).apply(),/Конфликт/)
  assert.equal(effect("new"),"ask")
  assert.ok(readSafe(root,".muagba/defaults/permissions/plugins/fixture.yaml"))
})

test("installing an identity pin preserves the project MCP fallback in the report and runtime",t=>{
  const {root,write} = fixture(t)
  const state = ()=>connectionPermissions(root,[],[{name:"docs",status:{status:"connected"}}],
    new Map([["docs",{type:"remote",url:"https://docs.example/mcp"}]]))
  fs.mkdirSync(join(root,".muagba/permissions/mcp"))
  write(".muagba/permissions/mcp/docs.yaml",`version: 1\nidentity: ${state().connections[0].identity}\nask: [{tool: docs_write}]\n`)
  const read = ()=>state().decision("docs_read",["*"]).effect
  assert.equal(read(),"ask")
  const plan = updatePlan(root,permissionSupply(pluginRoot,state().connections))
  assert.ok(plan.diff.some(line=>line.includes("mcp/docs.yaml") && line.includes("ask → ask")))
  plan.apply(true)
  assert.equal(read(),"ask")
})

test("owner-approved MCP upgrade restores defaults only for live, matching agent connections",t=>{
  const {root} = fixture(t)
  const names = ["narta-agent","narta"]
  const inventory = (url="original",status="connected")=>connectionPermissions(root,[],
    names.map(name=>({name,status:{status}})),new Map(names.map(name=>[name,{type:"remote",url}])))
  const decide = (name,...args)=>inventory(...args).decision(`${name}_get_task`,["*"]).effect
  const old = permissionSupply(pluginRoot,inventory().connections.map(c=>({...c,canAllow:false})))
  old.version = "0.7.2"
  updatePlan(root,old).apply(true)
  const supply = ()=>permissionSupply(pluginRoot,inventory().connections)
  const plan = updatePlan(root,supply())
  assert.equal(plan.compatible,false)
  assert.ok(plan.diff.some(line=>line.includes("narta-agent.yaml") && line.includes("ask → allow")))
  assert.equal(decide("narta-agent"),"ask")
  plan.apply(true)
  assert.equal(decide("narta-agent"),"allow")
  assert.equal(decide("narta"),"ask")
  assert.equal(decide("narta-agent","replacement"),"ask")
  assert.equal(decide("narta-agent","original","failed"),"ask")
  assert.equal(decide("narta-agent","original","disabled"),"deny")
  assert.equal(updatePlan(root,supply()).pending,false)
  updatePlan(root,supply(),true).apply()
  assert.equal(decide("narta-agent"),"ask")
})

test("manual conflict preserves previously accepted mandatory guard",t=>{
  const {root,write,supply} = fixture(t)
  updatePlan(root,supply).apply(true)
  write("opencode.jsonc",supply.template.replace('"resource": "ls *"','"resource": "ls local"'))
  supply.template = supply.template.replace('"resource": "pwd", "effect": "allow"','"resource": "pwd", "effect": "deny"')
  const p = updatePlan(root,supply)
  assert.ok(p.conflicts.length)
  assert.throws(()=>p.apply(),/Конфликт/)
  assert.equal(activeTemplate(root,supply.template).find(r=>r.resource==="pwd").effect,"allow")
})

test("read-only inspection, owner refusal, stale form, child and sibling, no secret in journal",async t=>{
  const {root,write} = fixture(t)
  const events = [], messages = []
  let execute, reply = "cancel", forms = 0, parentID
  const ctx = {
    command:{transform:cb=>cb({add:def=>{execute = text=>def.execute({sessionID:"session",prompt:{text}})}})},
    session:{
      synthetic:async x=>messages.push(x.text),
      get:async()=>({location:{directory:root},parentID}),
      form:{
        create:async()=>({id:String(++forms)}),
        get:async()=>{
          if (reply==="stale") write(".muagba/local/permissions.yaml","version: 1\n# changed\n")
          return {state:{status:"answered",answer:{decision:reply==="cancel"?"cancel":"apply"}}}
        },
      },
    },
  }
  const opts = {root,main:root,inventory:async()=>[],pluginRoot,log:(_,data)=>events.push(data),
    signal:new AbortController().signal,night:()=>false}
  const notify = await registerPermissionUpdate(ctx,opts)
  await notify("session")
  await execute("check")
  await execute("diff")
  assert.equal(forms,0)
  await execute("")
  assert.equal(events.at(-1).result,"cancelled")
  reply = "stale"
  await execute("")
  assert.equal(events.at(-1).result,"stale")
  parentID = "parent"
  await execute("")
  assert.equal(events.at(-1).result,"deferred")
  assert.equal(forms,2)
  assert.equal(readSafe(root,"@state"),null)
  await registerPermissionUpdate(ctx,{...opts,root:join(root,"sibling")})
  await execute("diff")
  assert.match(messages.at(-1),/roles\/reviewer/)
  await execute("")
  assert.match(messages.at(-1),/основном дереве/)
  assert.doesNotMatch(JSON.stringify([events,messages]),/private-secret/)
})
