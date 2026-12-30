import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {PLUGIN_ROOT} from "../../src/config.ts"
import {runScript} from "../../src/adapter.ts"
import {registerProjectPermissions} from "../../src/project-permission-hooks.ts"
import {operationChecks} from "../../src/permissions/operation-checks.ts"
import {createMonitor} from "../../src/permissions/monitor.ts"

const command = "rm probe.data"
const source = {type:"tool", id:"call", messageID:"msg"}
const event = {...source, sessionID:"s", agent:"build", tool:"shell", input:{command}}

async function fixture(t, night = false, fakeScripts = false) {
  const root = mkdtempSync(join(tmpdir(), "bash-approval-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  execFileSync("git", ["init","-q",root])
  mkdirSync(join(root,".opencode"))
  writeFileSync(join(root,".gitignore"),"probe.data\n")
  writeFileSync(join(root,"probe.data"),"intact")
  const requests = [], deferred = []
  const monitor = createMonitor({root, main:root, mode:night ? "night" : "day", night:()=>night,
    write:()=>{}, metadata:()=>({}), defer:assert.fail})
  const hooks={},hook=(name,fn)=>{hooks[name]=fn}
  const ctx = {tool:{hook},shell:{hook},session:{hook,get:async()=>({})},permission:{hook,assert:async request => {
    requests.push(request)
    const evaluation = {...request, effect:"allow"}
    await hooks.evaluate(evaluation)
    assert.equal(evaluation.effect,"ask")
    assert.match(evaluation.message,/probe\.data/)
  }}}
  await registerProjectPermissions(ctx,{root,main:root,pluginRoot:PLUGIN_ROOT,monitor,
    checks:operationChecks(fakeScripts?root:PLUGIN_ROOT,root),night:()=>night,defer:(...args)=>deferred.push(args),
    policy:{version:2,allow:["gh run list *","rg *","cat *","git status"],ask:[],deny:[]}})
  return {root, ctx, requests, deferred, evaluate:hooks.evaluate, before:hooks["execute.before"], observe:monitor.observe}
}

test("off skips the complete permission chain, including shell and secret checks", async t => {
  const {root, before, evaluate} = await fixture(t)
  writeFileSync(join(root,".git/muagba-guards-off"),"")
  await before({...event,input:{command:"git reset --hard"}})
  for (const command of ["rm -rf /usr", "python frame_lock.py unlock", "./.opencode/guards off"])
    await assert.doesNotReject(async()=>before({...event,input:{command}}))
  const secret = {action:"read", resources:[join(root,".env")], sessionID:"s", effect:"allow"}
  await evaluate(secret)
  assert.equal(secret.effect,"allow")
})

test("V2 checks actual targets of linked permission files", async t => {
  const {root,before} = await fixture(t)
  writeFileSync(join(root,".opencode/permissions.json"),"{}")
  symlinkSync(".opencode/permissions.json",join(root,"alias"))
  for (const path of ["alias",".opencode/permissions.json"])
    await assert.rejects(before({...event,tool:"edit",input:{path}}),/владелец/)
  await before({...event,tool:"edit",input:{path:"ordinary.txt"}})
})

test("publication policy leaves ordinary reads alone even when their arguments contain push", async t => {
  const {root,before,evaluate} = await fixture(t)
  writeFileSync(join(root,".opencode/branch-rules.json"),
    readFileSync(join(PLUGIN_ROOT,"template/.opencode/branch-rules.json")))

  for (const [command,original,expected] of [
    ["gh run list --event push --limit 3 --json status","allow","allow"],
    ["rg -n push docs","allow","allow"],
    ["cat docs/push.md","allow","allow"],
    ["gh run list --event push","ask","ask"],
  ]) {
    await before({...event,input:{command}})
    const request = {sessionID:event.sessionID,source,action:"shell",resources:[command],effect:original}
    await evaluate(request)
    assert.equal(request.effect,expected,command)
  }
  for (const command of ["git push origin main","bash -c 'git push origin main'"]) {
    const request = {sessionID:event.sessionID,source:{...source,id:command},
      action:"shell",resources:[command],effect:"allow"}
    await evaluate(request)
    assert.equal(request.effect,"deny",command)
  }
})

test("real guard asks once for this call even with native allow; no command is executed", async t => {
  const {root, before, requests, ctx, evaluate} = await fixture(t)
  await before(event)
  assert.equal(requests.length,1)
  const [request] = requests
  assert.deepEqual(request.source,source)
  assert.deepEqual(request.save,[])
  assert.deepEqual(request.resources,[command])
  assert.equal(request.metadata.cwd,root)
  assert.equal(request.metadata.required,true)
  const denied = {...request,effect:"deny"}
  await evaluate(denied)
  assert.equal(denied.effect,"deny")
  const rejection = new Error("declined")
  ctx.permission.assert = async () => { throw rejection }
  await assert.rejects(before(event), error => error === rejection)
  await before({...event,input:{command:"git status"}})
  assert.equal(readFileSync(join(root,"probe.data"),"utf8"),"intact")
})

test("a Bash approval covers only the next matching native request and never overrides deny", async t => {
  const {before, evaluate} = await fixture(t)
  async function check(effect, expected, resources = [command], origin = source, input = event.input) {
    const request = {sessionID:"s", source:origin, action:"shell", resources, effect, metadata:{input}}
    await evaluate(request)
    assert.equal(request.effect,expected)
  }
  await before(event)
  await check("ask","ask",[command],{...source,id:"other"})
  await check("ask","allow")
  await check("ask","ask")
  await before(event)
  await check("deny","deny")
  await check("ask","ask")
  await before(event)
  await check("ask","ask",[command,"other"])
  await check("ask","ask")
  await before(event)
  await check("ask","ask",[command],source,{command,workdir:"other"})
  await check("ask","ask")
})

test("night defers without an interactive prompt", async t => {
  const {before, requests, deferred} = await fixture(t,true)
  await assert.rejects(before(event),/отложен/)
  assert.deepEqual(deferred,[["shell",[command],"s","build"]])
  assert.equal(requests.length,0)
})

test("only an answered one-time preliminary question for this exact input counts, once", async t => {
  const {before, requests, observe} = await fixture(t)
  const ask = {sessionID:"s",source,action:"shell",resources:[command],metadata:{input:event.input}}
  const reply = (id, answer, data=ask) => {
    observe({type:"permission.asked",data:{...data,id}})
    if (answer) observe({type:"permission.replied",data:{requestID:id,sessionID:"s",reply:answer}})
  }
  reply("1","once",{...ask,metadata:{input:{command,workdir:"other"}}})
  reply("2","reject")
  reply("3",undefined)
  reply("5","always")
  reply("6","once",{...ask,source:{...source,id:"other"}})
  reply("7","once",{...ask,resources:["*"]})
  await before(event)
  assert.equal(requests.length,1)
  reply("4","once")
  await before(event)
  assert.equal(requests.length,1)
  reply("4","once")
  await before(event)
  assert.equal(requests.length,2,"replayed events do not restore consumed Bash consent")
  await before(event)
  assert.equal(requests.length,3)
})

test("a guard closing stdin before consuming the payload fails closed", async t => {
  const {root} = await fixture(t)
  const file = join(root,"early.sh")
  writeFileSync(file,"exec 0<&-\nexit 0\n")
  const result = await runScript(file,{cwd:root,input:"x".repeat(4*1024*1024)})
  assert.notEqual(result.code,0)
})

test("invalid results and branch failures block before confirmation", async t => {
  const {before,root,requests} = await fixture(t,false,true)
  mkdirSync(join(root,"scripts"))
  const script = (name,body) => writeFileSync(join(root,"scripts",name+".sh"),"cat >/dev/null\n"+body)
  script("branch_guard","exit 0")
  for (const body of ["exit 1","exit 2","echo broken","echo '{}'"]) {
    script("guard-bash",body)
    await assert.rejects(before(event),/guard-bash|blocked/)
  }
  script("guard-bash",`echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"reason"}}'`)
  script("branch_guard","exit 1")
  await assert.rejects(before(event),/branch/)
  assert.equal(requests.length,0)
})
