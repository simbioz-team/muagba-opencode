import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, symlinkSync, renameSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {managed} from "../../src/managed.ts"
import {toolSubjects} from "../../src/permissions/decision.ts"
import {coordinatorGrant} from "../../src/configuration/index.ts"

const sender = "ses_hq", one = "ses_one", two = "ses_two"
const grant = {sender, targets: {"T-1": one, "T-2": two}}
const scope = {task:"T-1", assignment:"current", run:"test"}
const command = {action:"message", ...scope, prompt:"report progress"}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"coordinators-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git = (...args) => execFileSync("git",args,{cwd:root})
  git("init","-q")
  git("-c","user.name=test","-c","user.email=t@t","commit","-qm","init","--allow-empty")
  const other = join(root,"tree")
  git("worktree","add","--detach","-q",other)
  mkdirSync(join(root,".muagba/local"),{recursive:true})
  mkdirSync(join(root,".muagba/orchestration"))
  writeFileSync(join(root,".gitignore"),"/.muagba/local/\n")
  const settings = join(root,".muagba/orchestration/config.yaml")
  writeFileSync(settings,"managed: true\n")
  const file = join(root,coordinatorGrant)
  const save = value=>writeFileSync(file, JSON.stringify(value), {mode:0o600})
  const sessions = Object.fromEntries([sender,one,two].map(id=>[id,{
    id,projectID:"project",location:{directory:id===sender?root:other},
  }]))
  const sent = []
  const session = {get:async({sessionID})=>sessions[sessionID], prompt:async message=>sent.push(message)}
  const plugin = managed({location:{project:{id:"project"}},session},root,async()=>[])
  const tools = {}
  plugin.register({add:tool=>{tools[tool.name]=tool}})
  const run = async (input=command,sessionID=sender)=>
    JSON.parse((await tools.muagba_run.execute(input,{sessionID})).content)
  for (const [task,id] of Object.entries(grant.targets))
    plugin.engine.control({...scope,task},id,"plan",{steps:[{id:"check",title:"check",kind:"lookup",risk:[]}]},{managed:true})
  return {root,other,plugin,session,sessions,sent,save,run,file,settings,git,tools}
}

test("owner-assigned sender messages two primary coordinators without controlling their runs",async t=>{
  const {plugin,sent,run,save,tools} = await fixture(t)
  assert.ok(tools.muagba_run.input.properties.action.enum.includes("message"))
  const prior = await run({...scope,action:"status"},one)
  await assert.rejects(run(),/coordinators.yaml/)
  save(grant)
  for (const [task,id] of Object.entries(grant.targets)) {
    const result = await run({...command,task})
    assert.equal(result.state,"sent")
    assert.equal(result.sessionID,id)
    assert.equal(sent.at(-1).sessionID,id)
    assert.equal(sent.at(-1).id,result.dispatch)
    assert.match(sent.at(-1).text,/поручение штаба ses_hq.*\n\nreport progress$/)
  }
  assert.notEqual(sent[0].id,sent[1].id)
  assert.equal(sent.length,2)
  await assert.rejects(run({...scope,action:"pause"}),/Unknown run/)
  assert.deepEqual(await run({...scope,action:"status"},one),prior)
  assert.throws(()=>plugin.before({tool:"opencode_session_prompt",sessionID:sender}),/Managed project/)
})

test("invalid grants, wrong task, changed session, project or checkout never deliver",async t=>{
  const {sessions,save,run,sent,settings,plugin,root} = await fixture(t)
  save(grant)
  await assert.rejects(run(command,"ses_unassigned"),/назначения/)
  for (const patch of [{task:"T-3"},{run:"wrong"},{assignment:"wrong"},{prompt:"  "}])
    await assert.rejects(run({...command,...patch}))
  for (const id of [sender,one]) {
    const prior = sessions[id]
    for (const patch of [{parentID:"child"},{id:two},{projectID:"other"},{time:{archived:1}}]) {
      sessions[id]={...prior,...patch}
      await assert.rejects(run(),/primary sessions|Unexpected project/)
    }
    sessions[id]={...prior,location:{directory:join(root,"missing")}}
    await assert.rejects(run(),id===sender?/primary sessions/:/Unexpected worktree/)
    sessions[id]=prior
  }
  for (const targets of [{"T-1":two,"T-2":one},{"T-1":sender,"T-2":two},
      {"T-1":one,"T-2":one},{...grant.targets,"T-3":"ses_three"}]) {
    save({sender,targets})
    await assert.rejects(run())
  }
  save(grant)
  plugin.engine.control(scope,one,"pause",{})
  await assert.rejects(run(),/active managed/)
  writeFileSync(settings,"managed: false\n")
  await assert.rejects(run(),/managed mode/)
  assert.deepEqual(sent,[])
})

test("grant is protected, ignored, unlinked and rechecked immediately before dispatch",async t=>{
  const {root,session,run,save,sent,file,git} = await fixture(t)
  assert.throws(()=>toolSubjects(root,root,{tool:"write",input:{path:coordinatorGrant}}),/владелец/)
  save(grant)
  chmodSync(file,0o644)
  await assert.rejects(run(),/0600/)
  chmodSync(file,0o600)
  git("add","-f",coordinatorGrant)
  await assert.rejects(run(),/вне Git/)
  git("reset","-q","HEAD","--",coordinatorGrant)
  renameSync(file,file+".original")
  symlinkSync(file+".original",file)
  await assert.rejects(run(),/Небезопасный файл/)
  renameSync(file+".original",file)
  const get=session.get
  session.get=async input=>{
    if(input.sessionID===one) rmSync(file)
    return get(input)
  }
  await assert.rejects(run(),/coordinators.yaml/)
  assert.deepEqual(sent,[])
})

test("ambiguous delivery reports its identifier without retrying",async t=>{
  const {session,run,save,sent}=await fixture(t)
  save(grant)
  session.prompt=async message=>{sent.push(message);throw Error("transport lost")}
  await assert.rejects(run(),error=>error.message.includes(sent[0].id)&&error.message.includes(one))
  assert.equal(sent.length,1)
})

test("a stale copy in a sibling cannot restore a previous coordinator",async t=>{
  const {plugin,other,save,run,sent}=await fixture(t)
  save(grant)
  const old = await run({...scope,action:"status"},one)
  plugin.engine.recoverCoordinator(scope,one,"ses_replacement")
  await assert.rejects(run(),/Unknown run/)
  const logs=join(other,".opencode/logs")
  mkdirSync(logs,{recursive:true})
  const file=join(logs,"execution.json")
  writeFileSync(file,JSON.stringify({runs:[old]}))
  await assert.rejects(run(),/Multiple orchestration stores/)
  writeFileSync(file,"{")
  await assert.rejects(run({...command,task:"T-2"}),/Multiple orchestration stores/)
  assert.deepEqual(sent,[])
})

test("a different repository at a registered worktree path receives nothing",async t=>{
  const {git,other,save,run,sent}=await fixture(t)
  save(grant)
  renameSync(other,other+"-moved")
  git("init","-q",other)
  assert.ok(git("worktree","list","--porcelain","-z").toString().split("\0").includes("worktree "+other))
  await assert.rejects(run(),/Unexpected worktree/)
  assert.deepEqual(sent,[])
})

test("coordinator transfer is fenced during handoff and released before awaiting OpenCode",async t=>{
  const {plugin,session,run,save}=await fixture(t)
  save(grant)
  const transfer=()=>plugin.engine.recoverCoordinator(scope,one,"ses_replacement")
  let held=false
  session.prompt=async()=>{
    assert.throws(transfer,{code:"EEXIST"})
    held=true
    await Promise.resolve()
    transfer()
  }
  assert.equal((await run()).state,"sent")
  assert.equal(held,true)
  await assert.rejects(run(),/Unknown run/)
})
