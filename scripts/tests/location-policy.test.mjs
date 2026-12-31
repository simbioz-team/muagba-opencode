import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { matchingSiblingPolicy, prepareLocation, provisionSibling } from "../../src/location-policy.ts"
import { inheritedPushWorktree, registeredPushWorktree } from "../../src/policy.ts"
import { runGate } from "../../src/gate.ts"
import { prepareWorktreeEnv } from "../../src/shared/worktree-env.ts"

for (const nested of [true,false]) test(`prepare worker environment before dispatch (nested=${nested})`, async t=>{
  const {root,dir,prepare,policy}=fixture(t,nested)
  rmSync(policy)
  const other=join(root,"../unused")
  execFileSync("git",["-C",root,"worktree","add","-q","--detach",other])
  writeFileSync(join(root,".git/info/exclude"),".env\n")
  if(nested) writeFileSync(join(root,".worktreeinclude"),".env\n.env.local\n.opencode/docsys-home\n")
  const target=join(dir,".env")
  await prepare()
  assert.equal(existsSync(target),false)
  const sample=Buffer.from("DEVELOPMENT=fixture\r\n")
  writeFileSync(join(root,".env"),sample)
  await prepare()
  assert.deepEqual(readFileSync(target),sample)
  assert.equal(statSync(target).mode & 0o077,0)
  assert.equal(existsSync(join(other,".env")),false)
  assert.equal(execFileSync("git",["-C",dir,"status","--porcelain"],{encoding:"utf8"}),"")
  writeFileSync(target,"local")
  await prepare()
  assert.equal(readFileSync(target,"utf8"),"local")
})

test("manual prompt from a subdirectory prepares only the linked worktree root",async t=>{
  const {root,dir}=fixture(t,false)
  const backend=join(dir,"backend")
  mkdirSync(backend)
  writeFileSync(join(root,".git/info/exclude"),".env\n")
  writeFileSync(join(root,".env"),"development")
  writeFileSync(join(backend,".env"),"service")
  await prepareWorktreeEnv(backend,root)
  assert.equal(readFileSync(join(dir,".env"),"utf8"),"development")
  assert.equal(readFileSync(join(backend,".env"),"utf8"),"service")
})

test("prepare a complete private environment on a different filesystem",async t=>{
  const {root}=fixture(t)
  const shm=statSync("/dev/shm",{throwIfNoEntry:false})
  if(!shm || shm.dev===statSync(root).dev) return t.skip("requires a separate tmpfs")
  const parent=mkdtempSync("/dev/shm/muagba-env-")
  t.after(()=>rmSync(parent,{recursive:true,force:true}))
  const dir=join(parent,"tree"), target=join(dir,".env")
  execFileSync("git",["-C",root,"worktree","add","-q","--detach",dir])
  writeFileSync(join(root,".git/info/exclude"),".env\n")
  const sample=Buffer.alloc(131073,65)
  writeFileSync(join(root,".env"),sample)
  await Promise.all([1,2,3].map(async()=>{
    await prepareWorktreeEnv(dir,root)
    assert.deepEqual(readFileSync(target),sample)
  }))
  assert.equal(statSync(target).mode & 0o777,0o600)
  assert.equal(statSync(target).nlink,1)
  assert.equal(execFileSync("git",["-C",dir,"status","--porcelain"],{encoding:"utf8"}),"")
  writeFileSync(target,"local")
  await prepareWorktreeEnv(dir,root)
  assert.equal(readFileSync(target,"utf8"),"local")
})

test("manual gate prepares an existing tree before invoking its check",async t=>{
  const {root,dir}=fixture(t)
  writeFileSync(join(root,".git/info/exclude"),".env\n")
  writeFileSync(join(root,".env"),"DEVELOPMENT=fixture")
  mkdirSync(join(dir,".opencode"))
  writeFileSync(join(dir,".opencode/check.sh"),"#!/bin/sh\ntest -s .env\n",{mode:0o755})
  const gate=await runGate(dir,"Stop")
  assert.equal(gate.ok,true,gate.output)
  assert.doesNotMatch(gate.output,/DEVELOPMENT/)
})

test("worktree environment respects exclusions, Git tracking and repository boundaries",async t=>{
  const {root,dir}=fixture(t,false)
  const other=fixture(t)
  const source=join(root,".env"), target=join(dir,".env"), spec=join(root,".worktreeinclude")
  const skip=async (owner=root)=>{
    await prepareWorktreeEnv(dir,owner)
    assert.equal(existsSync(target),false)
  }
  writeFileSync(source,"fixture")
  await skip()
  writeFileSync(join(root,".gitignore"),".env\n")
  await skip()
  writeFileSync(join(dir,".gitignore"),".env\n")
  await skip(other.root)
  writeFileSync(spec,".env\n!.env\n")
  await skip()
  writeFileSync(spec,".env.local\n")
  await skip()
  writeFileSync(spec,".env\n")
  execFileSync("git",["-C",root,"add","-f",".env"])
  await skip()
  execFileSync("git",["-C",root,"reset","-q","--",".env"])
  writeFileSync(target,"tracked")
  execFileSync("git",["-C",dir,"add","-f",".env"])
  rmSync(target)
  await skip()
})

test("worktree environment skips symlinks and publishes complete files under concurrent opens",async t=>{
  const {root,dir}=fixture(t)
  const source=join(root,".env"), target=join(dir,".env")
  writeFileSync(join(root,".git/info/exclude"),".env\n")
  symlinkSync(join(root,".opencode/permissions.json"),source)
  await prepareWorktreeEnv(dir)
  assert.equal(existsSync(target),false)
  rmSync(source)
  const sample=Buffer.alloc(131073,65)
  writeFileSync(source,sample)
  const outside=join(root,"outside")
  linkSync(source,outside)
  await prepareWorktreeEnv(dir)
  assert.equal(existsSync(target),false)
  rmSync(outside)
  symlinkSync(outside,target)
  await prepareWorktreeEnv(dir)
  assert.equal(existsSync(outside),false)
  rmSync(target)
  await Promise.all(Array.from({length:4},async()=>{
    await prepareWorktreeEnv(dir)
    assert.deepEqual(readFileSync(target),sample)
  }))
})

test("plain git sibling receives all role models and restrictions without global credentials",async t=>{
  const {root,dir}=fixture(t,false)
  const plugin="git+https://github.com/simbioz-team/muagba-opencode.git#v0.5.0-rc.8"
  const deny={action:"edit",resource:"*.env",effect:"deny"}
  const api=async()=>[{path:join(root,"opencode.jsonc"),info:{
    plugins:[plugin],mcp:{token:"secret"},permissions:[deny],
    agents:{"implementer-deep":{model:{providerID:"openai",model:"gpt-6.3-astra",variant:"high"}},
      reviewer:{model:"test/model",permissions:[deny]}}}}]
  await provisionSibling(root,dir,api)
  const file=join(dir,"opencode.jsonc")
  const saved=JSON.parse(readFileSync(file,"utf8"))
  assert.equal(saved.agents["implementer-deep"].model,"openai/gpt-6.3-astra#high")
  assert.deepEqual(saved.permissions,[deny])
  assert.deepEqual(saved.agents.reviewer.permissions,[deny])
  assert.equal(JSON.stringify(saved).includes("secret"),false)
  await provisionSibling(root,dir,async()=>assert.fail("existing config"))
  await provisionSibling(root,tmpdir(),async()=>assert.fail("foreign tree"))
})

test("sibling publication requires registered tree and exactly the provisioned rules",async t=>{
  const {root,dir,put}=fixture(t,false)
  const plugin="git+https://github.com/simbioz-team/muagba-opencode.git#v0.5.0-rc.15"
  const push={action:"shell",resource:"git push *",effect:"ask"}
  const readConfig=async (endpoint,location)=>{
    assert.equal(endpoint,"config")
    assert.equal(location,root,"do not start the target Location")
    return [{path:join(root,"opencode.jsonc"),info:{plugins:[plugin],permissions:[push],
      agents:{build:{model:"openai/test",permissions:[]}}}}]
  }
  const branchRules=".opencode/branch-rules.json"
  put(join(root,branchRules),{version:1})
  const remote=join(root,"origin.git")
  execFileSync("git",["init","--bare","-q",remote])
  execFileSync("git",["-C",root,"remote","add","origin",remote])
  assert.equal(registeredPushWorktree(root,dir),true)
  assert.equal(inheritedPushWorktree(root,dir),false)
  assert.equal(await matchingSiblingPolicy(root,dir,readConfig),false)
  await provisionSibling(root,dir,readConfig)
  assert.equal(await matchingSiblingPolicy(root,dir,readConfig),true)
  const file=join(dir,"opencode.jsonc")
  const initial=JSON.parse(readFileSync(file,"utf8"))
  for (const local of [
    {...initial,permissions:[{...push,effect:"deny"}]},
    {...initial,agents:{build:{...initial.agents.build,permissions:[{...push,effect:"deny"}]}}},
    {...initial,plugins:[plugin.replace("15","14")]},
    {...initial,policies:[]},
  ]) {
    put(file,local)
    assert.equal(await matchingSiblingPolicy(root,dir,readConfig),false)
  }
  put(file,initial)
  const overlay=join(dir,".opencode/opencode.jsonc")
  put(overlay,{permissions:[push]})
  assert.equal(await matchingSiblingPolicy(root,dir,readConfig),false)
  rmSync(overlay)
  put(join(dir,branchRules),{version:2})
  assert.equal(await matchingSiblingPolicy(root,dir,readConfig),false)
  assert.equal(await matchingSiblingPolicy(root,join(dir,"unrelated"),readConfig),false)
})

function fixture(t, nested = true) {
  const tmp = mkdtempSync(join(tmpdir(), "location-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, "main")
  const dir = nested ? join(root, ".opencode/worktrees/task") : join(tmp, "task")
  mkdirSync(join(root, ".opencode"), { recursive: true })
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=test", "-c", "user.email=t@example.org", ...args])
  git("init", "-q")
  git("commit", "-qm", "base", "--allow-empty")
  git("worktree", "add", "-q", "--detach", dir)
  const put = (path, data) => writeFileSync(path, JSON.stringify(data))
  const policy = join(root, ".opencode/permissions.json")
  put(policy, { version: 1 })
  put(join(root, ".opencode/routing.json"), { version: 1, profiles: { fast: { minimal: ["test/model"] } }, token: "secret" })
  const role = { id: "reviewer", mode: "subagent", model: {providerID:"test", id:"model"},
    permissions: [{action:"edit", resource:"*", effect:"deny"}] }
  const child = {id:"child", projectID:"p", agent:"reviewer", model:role.model, parentID:"boss", location:{directory:dir}}
  const ctx = { location:{project:{id:"p"}}, session:{get:async()=>child} }
  const target = structuredClone(role)
  const source = {type:"package", target:"git+https://github.com/simbioz-team/muagba-opencode.git#main", version:"sha"}
  const api = async (endpoint, directory) => {
    assert.ok([root, dir].includes(directory))
    if (endpoint === "config") return [{type:"document", path:join(directory,"opencode.jsonc"),
      info:{plugins:[source.target], mcp:{token:"secret"}}}]
    if (endpoint === "location") return {directory, project:{id:"p", canonical:root}}
    if (endpoint === "plugin") return {location:{directory}, data:[{id:"muagba.base", source, state:{status:"active"}}]}
    assert.equal(endpoint, "agent")
    return {location:{directory}, data:[directory === root ? role : target]}
  }
  const prepare = () => prepareLocation(ctx, root, dir, "reviewer", api)
  return {root, dir, policy, put, child, target, prepare, api, ctx}
}

for (const separate of [false,true]) test(`YAML routing ignores inactive JSON in ${separate ? "separate" : "canonical"} checkout`, async t => {
  const {root,dir,child,api,ctx} = fixture(t,false)
  const coordinator = separate ? join(root,"../coordinator") : root
  if (separate) execFileSync("git",["-C",root,"worktree","add","-q","--detach",coordinator])
  writeFileSync(join(root,"opencode.jsonc"),"{}")
  mkdirSync(join(coordinator,".muagba/orchestration"),{recursive:true})
  const yaml = join(coordinator,".muagba/orchestration/routing.yaml")
  const policy = {version:2, active:"team", presets:{team:{profiles:{standard:{normal:["test/model"]}}}}}
  writeFileSync(yaml,JSON.stringify({active:policy.active,presets:policy.presets}))
  writeFileSync(join(root,".opencode/routing.json"),"{broken-canonical")
  mkdirSync(join(dir,".opencode"),{recursive:true})
  const workerLegacy = join(dir,".opencode/routing.json")
  writeFileSync(workerLegacy,"{broken-worker")
  if (!separate) await provisionSibling(root,dir,api)
  const verify = await prepareLocation(ctx,coordinator,dir,"reviewer",api,"test/model",{source:"yaml",policy})
  assert.equal(readFileSync(workerLegacy,"utf8"),"{broken-worker")
  await verify(child,"boss")
  writeFileSync(yaml,readFileSync(yaml,"utf8").replace("test/model","test/other"))
  await assert.rejects(verify(child,"boss"),/Changed permissions or routing policy/)
})

test("nested tree keeps every named routing preset without extra fields", async t => {
  const {root, dir, prepare, child, put} = fixture(t)
  put(join(root, ".opencode/routing.json"), {
    version:2, active:"openai", token:"secret",
    presets:{
      openai:{description:"main", profiles:{fast:{minimal:["p/model"]}},
        limits:{workers:2}, providers:["ignored"], headers:"secret"},
      opencode:{profiles:{standard:{normal:["q/model#high"]}}},
    },
  })
  const verify = await prepare()
  const saved = JSON.parse(readFileSync(join(dir, ".opencode/routing.json")))
  assert.deepEqual(saved, {
    version:2, active:"openai",
    presets:{
      openai:{description:"main", profiles:{fast:{minimal:["p/model"]}}, limits:{workers:2}},
      opencode:{profiles:{standard:{normal:["q/model#high"]}}},
    },
  })
  assert.equal(JSON.stringify(saved).includes("secret"),false)
  await verify(child, "boss")
})

test("nested tree inherits plugin, routing only; missing role before and lost deny after move block", async t => {
  const {dir, prepare, child, target} = fixture(t)
  const verify = await prepare()
  target.permissions.push({...target.permissions[0]})
  assert.equal(existsSync(join(dir, "opencode.jsonc")), false)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".opencode/routing.json"))), {version:1, profiles:{fast:{minimal:["test/model"]}}})
  await verify(child, "boss")
  target.permissions.push({action:"edit", resource:"*", effect:"allow"})
  await assert.rejects(verify(child, "boss"), /reviewer/)
  target.id = "build"
  await assert.rejects(prepare(), /reviewer/)
})

test("sibling gets minimal plugin and model, never MCP or credentials; checks moved session", async t => {
  const {dir, prepare, child} = fixture(t, false)
  const verify = await prepare()
  const config = JSON.parse(readFileSync(join(dir, "opencode.jsonc")))
  assert.deepEqual(config, {plugins:["git+https://github.com/simbioz-team/muagba-opencode.git#main"], agents:{reviewer:{model:"test/model"}}})
  await prepare()
  const original = structuredClone(child)
  child.model = {providerID:"other", id:"model"}
  await assert.rejects(verify(original, "boss"), /session/)
})

test("foreign directory, symlink and conflicting routing refuse without overwrite", async t => {
  const {root, dir, ctx, api, put, prepare} = fixture(t)
  await assert.rejects(prepareLocation(ctx, root, tmpdir(), "reviewer", api), /worktree/)
  symlinkSync(join(root, ".opencode"), join(dir, ".opencode"))
  await assert.rejects(prepare(), /symlink/)
  rmSync(join(dir, ".opencode"))
  mkdirSync(join(dir, ".opencode"))
  const path = join(dir, ".opencode/routing.json")
  put(path, {version:2})
  await assert.rejects(prepare(), /routing/)
  assert.equal(readFileSync(path,"utf8"), '{"version":2}')
})

test("no canonical config or an unknown version leaves verification disabled", async t => {
  const {root, dir, ctx, policy, put} = fixture(t)
  mkdirSync(join(dir, ".opencode"))
  put(join(dir, ".opencode/permissions.json"), {version:1})
  rmSync(policy)
  for (const version of [undefined, 99, "1"]) {
    if (version) put(policy, {version})
    const verify = await prepareLocation(ctx, dir, root, "reviewer", async()=>assert.fail())
    await verify({}, "boss")
  }
})

test("version 2 verifies the real Location without requiring a blanket edit deny", async t => {
  const { root, dir, ctx, policy, put, api } = fixture(t)
  put(policy, { version: 2, allow: [], ask: [], deny: [] })
  const noEditDeny = async (endpoint, where) => {
    const result = await api(endpoint, where)
    if (endpoint === "agent") for (const role of result.data)
      role.permissions = role.permissions.filter(rule => rule.action !== "edit")
    return result
  }
  const verify = await prepareLocation(ctx, root, dir, "reviewer", noEditDeny)
  assert.equal(typeof verify, "function")
  put(policy, {version:2,allow:[],ask:[],deny:[],profiles:[]})
  await assert.rejects(prepareLocation(ctx, root, dir, "reviewer", noEditDeny), /Missing edit deny/)
})
