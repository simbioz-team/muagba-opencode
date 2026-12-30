import assert from "node:assert/strict"
import {cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from "node:fs"
import {execFileSync} from "node:child_process"
import {tmpdir} from "node:os"
import {join} from "node:path"
import test from "node:test"
import {runInThisContext} from "node:vm"
import {parse, stringify} from "yaml"
import {orchestration} from "../../src/orchestration.ts"
import {route} from "../../src/routing.ts"
import {managed, directDispatch} from "../../src/managed.ts"
import {orchestrationDefinitions} from "../../src/orchestration/configuration.ts"
import {initializeProjectConfiguration} from "../../src/configuration/index.ts"
import {configurationSetupTool} from "../../src/configuration/setup.ts"

test("legacy policy controls writer isolation and standalone reviewer diagnostics", async t => {
  const root = mkdtempSync(join(tmpdir(), "role-policy-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  for (const dir of ["src", "agents"])
    cpSync(join(import.meta.dirname, "../..", dir), join(root, dir), {recursive:true})
  symlinkSync(join(import.meta.dirname, "../../node_modules"), join(root, "node_modules"), "dir")
  mkdirSync(join(root, "scripts"))
  const generator = join(root, "scripts/plugin-readers.mjs")
  cpSync(join(import.meta.dirname, "../plugin-readers.mjs"), generator)
  execFileSync(process.execPath, [generator])
  const file = join(root, "src/permissions/legacy/policy.yaml")
  const text = readFileSync(file, "utf8")
  const changed = parse(text)
  changed.readers[changed.readers.indexOf("architect")] = "implementer-light"
  changed.writers[changed.writers.indexOf("implementer-light")] = "architect"
  mkdirSync(join(root, "docs"))
  const check = role => {
    writeFileSync(join(root,"docs/workflow.md"), `## Кто делает\n\n- **Проверяющий:** ${role} ← агент\n`)
    return execFileSync("python3", ["-IS", "-c", `
import sys, pathlib
sys.path.insert(0, sys.argv[1])
import setup_state as s
s.HERE = pathlib.Path.cwd() / "scripts"
print(s.pr_roles_split(s.Ctx(pathlib.Path.cwd())).verdict)
`, join(import.meta.dirname,"..")], {cwd:root, encoding:"utf8"}).trim()
  }
  assert.equal(check("architect"), "ok")
  writeFileSync(file, stringify(changed))
  const {select} = await import(join(root, "src/routing.ts"))
  assert.throws(() => select({kind:"mechanical", risk:["data"]}), /Inconsistent legacy/)
  assert.throws(() => select({kind:"mechanical", risk:[]}, false, {mechanical:"implementer"}), /Inconsistent legacy/)
  for (const risk of [[], ["data"]]) {
    const choice = select({kind:"design", risk})
    assert.equal(choice.agent, "architect")
    assert.equal(choice.writer, true)
  }
  assert.equal(check("architect"), "fail")
  execFileSync(process.execPath, [generator, "--build"])
  assert.equal(check("architect"), "fail")
  assert.equal(check("implementer-light"), "ok")
  assert.equal(check("reviewer-deep"), "ok")
  changed.readers.push("architect")
  writeFileSync(file, stringify(changed))
  assert.equal(check("architect"), "fail")
  const unrestricted = parse(text)
  unrestricted.readerRules = [{action:"edit", resource:"*", effect:"allow"}]
  writeFileSync(file, stringify(unrestricted))
  execFileSync(process.execPath, [generator, "--build"])
  assert.equal(check("reviewer"), "fail")
  unrestricted.readerRules = [{action:"*", resource:"*", effect:"deny"}]
  writeFileSync(file, stringify(unrestricted))
  execFileSync(process.execPath, [generator, "--build"])
  assert.equal(check("reviewer"), "ok")
  rmSync(file)
  assert.equal(check("reviewer"), "fail")
})

const catalog = ["cheap","deep"].map(id => ({
  providerID:"p",id,capabilities:{tools:true},variants:[{id:"low"},{id:"high"}],limit:{context:8000},
}))
const policy = {version:1,profiles:{
  standard:{normal:["p/cheap#medium","p/cheap#low"]},expert:{high:["p/deep#high"]},
}}
const work = {kind:"implementation",risk:[],resources:["src/a.ts"]}
assert.equal(route(policy,catalog,work).model.variant,"low")
assert.equal(route(policy,catalog,{...work,risk:["transactions"]}).agent,"implementer-deep")
assert.throws(() => route(policy,catalog,{...work,minContext:9000}), /No eligible/)
assert.throws(() => route(policy,[],work), /No eligible/)

const presets = {version:2,active:"openai",presets:{
  openai:{profiles:{standard:{normal:["openai/cheap#low"]}}},
  opencode:{profiles:{standard:{normal:["opencode-go/cheap#low","openai/cheap#high"]}}},
}}
const mixedCatalog = [
  {...catalog[0],providerID:"openai"},
  {...catalog[0],providerID:"opencode-go"},
  {...catalog[1],providerID:"openai"},
]
assert.equal(route(presets,mixedCatalog,work).preset,"openai")
assert.equal(route(presets,mixedCatalog,work).model.variant,"low")
assert.equal(route(presets,mixedCatalog,work,false,"opencode").preset,"opencode")
assert.equal(route(presets,mixedCatalog,work,false,"opencode").model.providerID,"opencode-go")
assert.equal(route({...presets,presets:{...presets.presets,opencode:{profiles:{
  standard:{normal:["opencode-go/missing#low","openai/cheap#high"]},
}}}},mixedCatalog,work,false,"opencode").model.providerID,"openai")
assert.throws(() => route(presets,mixedCatalog,work,false,"missing"), /Unknown routing preset/)
assert.throws(() => route({...presets,active:"missing"},mixedCatalog,work), /Unknown routing preset/)
const dir = mkdtempSync(join(tmpdir(),"muagba-orchestration-"))
try {
  await test("initial project setup records all orchestration defaults and creates override files", async () => {
    const root = join(dir, "setup")
    const definitions = orchestrationDefinitions()
    const tool = configurationSetupTool(root, orchestrationDefinitions)
    const {schemaVersions} = JSON.parse((await tool.execute()).content)
    assert.deepEqual(Object.keys(schemaVersions).sort(), ["config.yaml", ...definitions.map(definition => definition.path)].sort())
    for (const definition of definitions) {
      const {path, defaults} = definition
      assert.equal(readFileSync(join(root, ".muagba", "defaults", path), "utf8"), defaults)
      assert.ok(readFileSync(join(root, ".muagba", path), "utf8").includes(`../defaults/${path}`))
    }

    const existing = join(dir, "setup-existing")
    const previous = await configurationSetupTool(existing).execute()
    assert.deepEqual(await configurationSetupTool(existing, orchestrationDefinitions).execute(), previous)
  })
  let e = orchestration(dir)
  const scope = {task:"T",assignment:"A",run:"R"}
  const steps = ["S03","S03.01","S03.02"].map((id,i) => ({
    id,title:id,...work,parent:i ? "S03": undefined,needs:i ? ["S03"] : [],
  }))
  const control = (action,input={}) => e.control(scope,"boss",action,input)
  await test("concurrent budget reservations, path overlap and stop", () => {
    const engine = orchestration(join(dir,"reservations"))
    const jobs = ["src","src/file","docs"].map((r,i)=>({...steps[0],id:"job"+i,resources:[r]}))
    engine.control(scope,"A","plan",{steps:jobs,budgetUSD:1})
    engine.reserve(scope,"A","job0",policy,catalog)
    assert.throws(()=>engine.reserve(scope,"A","job1",policy,catalog),/overlapping/)
    engine.reserve(scope,"A","job2",policy,catalog)
    for (const i of [0,2]) engine.patch(scope,"A","job"+i,1,{sessionID:"session"+i})
    engine.send({...scope,reserveUSD:0.6},"A","session0",1,"work","msg_0")
    assert.throws(()=>engine.send({...scope,reserveUSD:0.6},"A","session2",1,"work","msg_2"),/Budget/)
    const stopped = engine.control(scope,"A","stop",{})
    assert.equal(engine.spending(stopped).reservedUSD,0.6)
    assert.equal(stopped.steps[2].attempts[0].status,"failed")
    assert.throws(()=>engine.control(stopped,"A","resume",{}),/Stopped/)
  })
  await test("authority is fenced across transfers, pause and restart; delivery is durable", () => {
    const path = join(dir,"authority")
    const engine = orchestration(path)
    engine.control(scope,"A","plan",{steps})
    engine.reserve(scope,"A","S03",policy,catalog)
    engine.patch(scope,"A","S03",1,{sessionID:"first"})
    assert.equal(engine.recoverCoordinator(scope,"A","B"),2)
    assert.equal(engine.recoverCoordinator({...scope,epoch:2},"B","A"),3)
    assert.throws(()=>engine.patch(scope,"A","S03",1,{status:"running"}),/Stale/)
    const third = {...scope,epoch:3}
    engine.control(third,"A","rework",{step:"S03",attempt:1,evidence:"interrupted"})
    engine.reserve(third,"A","S03",policy,catalog)
    assert.throws(()=>engine.patch(third,"A","S03",2,{sessionID:"first"}),/already bound/)
    engine.patch(third,"A","S03",2,{sessionID:"second"})
    engine.send(third,"A","second",2,"work","msg_1")
    const other = orchestration(path)
    assert.throws(()=>other.send(third,"A","second",2,"work","msg_1"),/Already dispatched/)
    assert.throws(()=>other.send(third,"A","second",2,"different","msg_1"),/conflict/)
    assert.equal(other.control(third,"A","pause",{}).epoch,4)
    assert.equal(other.worker("second").attempt.dispatches[0].state,"uncertain")
    assert.equal(other.control({...scope,epoch:4},"A","resume",{}).epoch,5)
    assert.throws(()=>engine.control(third,"A","pause",{}),/Stale/)
    engine.acknowledge("second","msg_1","sent")
    assert.equal(other.worker("second").attempt.dispatches[0].state,"sent")
  })
  const reserve = id => e.reserve(scope,"boss",id,policy,catalog)
  assert.throws(() => control("plan",{steps:[{...steps[0],needs:["S03"]}]}),/cyclic/)
  assert.deepEqual(control("plan",{steps}).ready,["S03"])
  assert.throws(() => e.assertManagedDispatch("subagent","boss"), /muagba_run/)
  assert.throws(() => e.assertManagedDispatch("muagba_dispatch","boss"), /muagba_run/)
  e.assertManagedDispatch("muagba_run","boss")
  e.assertManagedDispatch("subagent","unrelated")
  assert.throws(() => reserve("S03.01"),/not ready/)
  function charge(sessionID,cost,model) {
    const data = {sessionID,assistantMessageID:"msg-"+cost,model,started:1}
    e.collect({type:"session.step.started",data})
    const end = {type:"session.step.ended",created:4,data:{...data,cost,
      tokens:{input:1,output:2,reasoning:3,cache:{read:4,write:5}}}}
    e.collect(end)
    e.collect(end)
    e.collect({...end,type:"session.usage.updated"})
  }
  function perform(step,cost,action="accept") {
    const {attempt:a} = reserve(step)
    assert.throws(() => reserve(step), /not ready/)
    if (step==="S03.01") assert.throws(() => reserve("S03.02"), /overlapping/)
    const sessionID = step+"-"+a.number
    e.patch(scope,"boss",step,a.number,{sessionID,status:"running"})
    const input = {step,attempt:a.number,evidence:"verified",reason:"repeated-defect"}
    assert.throws(() => control("accept",input), /finished/)
    charge(sessionID,cost,a.route.model)
    e.finish(sessionID,"checking")
    control(action,input)
    return a.route.model
  }
  perform("S03",0.1)
  perform("S03.01",0.2,"rework")
  e = orchestration(dir)
  assert.equal(perform("S03.01",0.3).id,"deep")
  perform("S03.02",0.4)
  charge("boss",0.15,catalog[1])
  assert.equal(control("close").complete,true)
  e.assertManagedDispatch("subagent","boss")
  assert.throws(() => e.assertManagedDispatch("subagent","S03-1"), /muagba_run/)
  e.control({...scope,task:"other"},"boss","plan",{steps})
  charge("boss",null,catalog[0])
  const r = JSON.parse(e.stats(scope,"detail"))
  assert.equal(r.total.recordedUSD,1.15)
  assert.equal(r.total.calls,5)
  assert.equal(r.total.tokens,75)
  assert.equal(r.groups.find(g => g.dimension==="step" && g.key.at(-1)==="S03").recordedUSD,1)
  assert.equal(JSON.parse(e.stats({task:"other"})).total.unpriced,1)
  assert.equal(e.stats(scope,"csv").split("\n").length,6)
  const prices = new Map([["p/cheap",[{input:1,output:2,cache:{read:1,write:1}}]]])
  assert.equal(JSON.parse(e.stats(scope,"detail",prices)).calls[0].estimatedUSD,20/1e6)
  assert.equal(JSON.parse(e.stats({task:"T",until:4})).total.calls,0)
  const aux = {sessionID:"boss",source:"compaction",model:catalog[0],cost:0.05,
    tokens:{input:50,output:2,reasoning:0,cache:{read:0,write:0}}}
  e.collect({type:"session.compaction.ended",id:"compact",created:6,data:aux})
  e.collect({type:"session.usage.recorded",id:"usage",created:7,data:aux})
  assert.equal(JSON.parse(e.stats({task:"other",from:5})).total.calls,1)

  // Exercise the real tool boundary, Git and gate with a simulated session transport.
  const root = join(dir,"project")
  mkdirSync(join(root,".opencode"),{recursive:true})
  assert.equal(managed({},root,async()=>catalog),undefined)
  writeFileSync(join(root,".opencode","routing.json"),JSON.stringify(policy))
  const checkOutput = `failure at start\n${"details\n".repeat(900)}`
  writeFileSync(join(root,".opencode","check.sh"),
    `test -f result.txt || { printf '%s' '${checkOutput}'; echo 'failure on stderr' >&2; exit 23; }\n`)
  function git(cwd,...args) {
    return execFileSync("git",["-c","user.name=Test","-c","user.email=t@example.org",...args],
      {cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim()
  }
  git(root,"init","-q")
  git(root,"add",".opencode")
  git(root,"commit","-qm","initial")
  writeFileSync(join(root,".git/info/exclude"),".env\n")
  writeFileSync(join(root,".env"),"DEVELOPMENT=fixture\n")
  const parent = {projectID:"project",location:{directory:root},permissions:[{action:"shell",resource:"push",effect:"deny"}]}
  const coordinators = {
    boss:parent,
    replacement:{...parent},
    unrelated:{...parent},
    occupied:{...parent},
    otherLocation:{...parent,location:{directory:dir}},
  }
  let child, sessions = 0, prompts = 0, mismatch = true, lastPrompt
  let worktreeWait, returnedDirectory, afterMove, loseAcknowledgement
  let worktreesCreated = 0
  const ctx = {
    location:{project:{id:"project"}},
    worktree:{create:async({name,from})=>{
      assert.equal(from,root)
      worktreesCreated++
      if (returnedDirectory) return {directory:returnedDirectory}
      if (worktreeWait) {
        worktreeWait.entered.resolve()
        await worktreeWait.release.promise
      }
      const directory = join(dir,name)
      git(root,"worktree","add","--detach",directory,"HEAD")
      return {directory}
    }},
    session:{
      get:async({sessionID})=>coordinators[sessionID] ?? child,
      create:async input=>{
        child = {projectID:parent.projectID,location:parent.location,...input,id:`child-${++sessions}`}
        if (mismatch) child.model=catalog[1]
        return child
      },
      move:async({directory})=>{child.location={directory}; afterMove?.(directory)},
      prompt:async({text})=>{
        if (!prompts) {
          assert.equal(readFileSync(join(child.location.directory,".env"),"utf8"),"DEVELOPMENT=fixture\n")
          assert.doesNotMatch(text,/DEVELOPMENT=fixture/)
        }
        lastPrompt = text
        prompts++
        if (loseAcknowledgement) throw Object.assign(Error("Transport closed"),{_tag:"HttpClientError",status:504})
      },
    },
  }
  const plugin = managed(ctx,root,async()=>catalog)
  const tools = {}
  plugin.register({add:t=>{tools[t.name]=t}})
  async function run(action,body={}) {
    return JSON.parse((await tools.muagba_run.execute({...scope,action,...body},{sessionID:"boss"})).content)
  }
  await run("plan",{steps:[steps[0]]})
  const base = git(root,"rev-parse","HEAD")
  const job = {step:"S03",prompt:"create result",branch:"fix/test1",base}
  const permissionsFile = join(root,".opencode/permissions.json")
  writeFileSync(permissionsFile,"{broken")
  await assert.rejects(run("dispatch",job),/Invalid JSON: .*permissions\.json/)
  assert.deepEqual((await run("status")).steps[0].attempts,[])
  assert.equal(worktreesCreated,0)
  rmSync(permissionsFile)
  await assert.rejects(run("dispatch",{...job,base:undefined}),/expected Git base/)
  await assert.rejects(run("dispatch",{...job,base:"nonexistent"}),/rev-parse/)
  git(root,"branch","fix/existing")
  await assert.rejects(run("dispatch",{...job,branch:"fix/existing"}),/already exists/)
  assert.equal(worktreesCreated,0)
  await assert.rejects(run("dispatch",job),/Unexpected child/)
  assert.equal(prompts,0)
  await run("rework",{step:job.step,attempt:1,evidence:"model unavailable",reason:"infrastructure"})
  mismatch=false
  const [result] = await run("advance",{jobs:[{...job,branch:"fix/test2"}]})
  assert.equal(prompts,1)
  assert.equal(child.permissions[0].effect,"deny")
  const location = result.directory
  writeFileSync(join(location,"result.txt"),"ok")
  git(location,"add","result.txt")
  git(location,"commit","-qm","result")
  await plugin.complete(result.sessionID,child)
  assert.equal((await run("status")).steps[0].attempts[1].gate,"pass")
  writeFileSync(join(location,"result.txt"),"changed")
  await assert.rejects(run("accept",{step:job.step,attempt:2,evidence:"ok"}),/changed since gate/)
  await run("rework",{step:job.step,attempt:2,evidence:"changed after gate"})
  const failed = await run("dispatch",{...job,branch:"fix/test3"})
  writeFileSync(join(failed.directory,"other.txt"),"work that fails the check")
  git(failed.directory,"add","other.txt")
  git(failed.directory,"commit","-qm","failed result")
  await plugin.complete(failed.sessionID,child)
  const blocked = (await run("status")).steps[0].attempts[2]
  assert.equal(blocked.status,"blocked")
  assert.equal(blocked.gate,"block")
  assert.equal(blocked.gateFailure.code,23)
  assert.equal(blocked.gateFailure.outputTail.length,6000)
  assert.match(blocked.gateFailure.outputTail,/failure on stderr$/)
  assert.doesNotMatch(blocked.gateFailure.outputTail,/failure at start/)
  const fullOutput = readFileSync(blocked.gateFailure.logPath,"utf8")
  assert.ok(fullOutput.startsWith(checkOutput))
  assert.ok(fullOutput.endsWith("failure on stderr\n"))

  await run("close",{evidence:"Finished the execution tests"})
  const isolationScope = {...scope, run:"isolation"}
  const isolate = (action,body={}) => run(action,{...isolationScope,...body})
  await isolate("plan",{steps:[steps[0]]})
  const beforeIsolation = prompts
  const originalBranch = git(root,"branch","--show-current")
  returnedDirectory = root
  await assert.rejects(isolate("dispatch",{...job,branch:"fix/unsafe-tree"}),/fresh worktree/)
  assert.equal(git(root,"branch","--show-current"),originalBranch)
  returnedDirectory = undefined
  await isolate("rework",{step:job.step,attempt:1,evidence:"Provided checkout was already in use"})
  afterMove = directory => git(directory,"switch","--detach",base)
  await assert.rejects(isolate("dispatch",{...job,branch:"fix/wrong-branch"}),/Wrong dispatch branch or base/)
  await isolate("rework",{step:job.step,attempt:2,evidence:"Branch changed during setup"})
  afterMove = directory => git(directory,"commit","--allow-empty","-qm","unexpected starting commit")
  await assert.rejects(isolate("dispatch",{...job,branch:"fix/wrong-sha"}),/Wrong dispatch branch or base/)
  afterMove = undefined
  assert.equal(prompts,beforeIsolation)
  await isolate("close",{evidence:"No mismatched worktree or commit was dispatched"})

  const recoveryScope = {...scope, run:"recovery"}
  async function recover(action,body={},sessionID="boss") {
    return JSON.parse((await tools.muagba_run.execute({...recoveryScope,action,...body},{sessionID})).content)
  }
  await recover("plan",{steps:[steps[0]]})
  const {attempt:abandoned} = plugin.engine.reserve(recoveryScope,"boss",job.step,policy,catalog)
  const abandonedDirectory = join(dir,"preserved-start")
  mkdirSync(abandonedDirectory)
  writeFileSync(join(abandonedDirectory,"checkpoint.txt"),"keep")
  plugin.engine.patch(recoveryScope,"boss",job.step,abandoned.number,{
    directory:abandonedDirectory,branch:"fix/preserved-start",sessionID:"unprompted-child",
  })

  const beforeRecovery = prompts
  const recovered = (await recover("resume")).steps[0].attempts[0]
  assert.equal(recovered.status,"failed")
  assert.equal(recovered.reason,"interrupted-before-prompt")
  assert.equal(recovered.directory,abandonedDirectory)
  assert.equal(recovered.branch,"fix/preserved-start")
  assert.equal(recovered.sessionID,"unprompted-child")
  assert.equal(readFileSync(join(abandonedDirectory,"checkpoint.txt"),"utf8"),"keep")
  assert.deepEqual((await recover("resume")).steps[0].attempts,[recovered])
  assert.equal(prompts,beforeRecovery)
  await recover("rework",{step:job.step,attempt:abandoned.number,evidence:"Interruption verified",reason:"infrastructure"})

  worktreeWait = {entered:Promise.withResolvers(),release:Promise.withResolvers()}
  const pendingDispatch = recover("dispatch",{...job,branch:"fix/recovered-start"})
  try {
    await worktreeWait.entered.promise
    managed(ctx,root,async()=>catalog).engine.recoverStart(recoveryScope,"boss",job.step,2)
    const active = (await recover("resume")).steps[0].attempts[1]
    assert.equal(active.status,"starting")
    assert.equal(prompts,beforeRecovery)
  } finally {
    worktreeWait.release.resolve()
  }
  const resumedDispatch = await pendingDispatch
  worktreeWait = undefined
  child.time = {busy:1}
  assert.equal((await recover("resume")).steps[0].attempts[1].status,"running")
  assert.equal(prompts,beforeRecovery+1)

  const takeover = {previousCoordinator:"boss"}
  parent.time = {busy:1}
  await assert.rejects(recover("resume",takeover,"replacement"),/previous coordinator is not stopped/i)
  parent.time.idle = 2
  await assert.rejects(recover("resume",takeover,"replacement"),/previous coordinator is not stopped/i)
  parent.outcome = "interrupted"
  await assert.rejects(recover("resume",takeover,"otherLocation"),/coordinator.*location/i)
  await assert.rejects(recover("resume",takeover,child.id),/primary coordinator/i)
  coordinators.unrelated.outcome = "failed"
  await assert.rejects(recover("resume",{previousCoordinator:"unrelated"},"replacement"),/Unknown run for this coordinator/)
  plugin.engine.control({...scope,task:"occupied"},"occupied","plan",{steps:[steps[0]]})
  await assert.rejects(recover("resume",takeover,"occupied"),/already bound/)

  const takenOver = await recover("resume",takeover,"replacement")
  assert.equal(takenOver.coordinator,"replacement")
  assert.equal(takenOver.coordinatorTransfers.length,1)
  assert.equal(takenOver.coordinatorTransfers[0].from,"boss")
  assert.equal(takenOver.coordinatorTransfers[0].to,"replacement")
  assert.equal(takenOver.steps[0].attempts[0].status,"rework")
  assert.equal(takenOver.steps[0].attempts[1].status,"running")
  assert.equal(takenOver.steps[0].attempts[1].sessionID,resumedDispatch.sessionID)
  await assert.rejects(recover("status"),/Unknown run for this coordinator/)
  assert.throws(() => plugin.engine.assertManagedDispatch("subagent","boss"), /muagba_run/)
  assert.throws(() => plugin.engine.assertManagedDispatch("muagba_dispatch","replacement"), /muagba_run/)
  await assert.rejects(recover("resume",takeover,"unrelated"),/Unknown run for this coordinator/)
  assert.equal((await recover("resume",takeover,"replacement")).coordinatorTransfers.length,1)
  assert.equal(prompts,beforeRecovery+1)

  writeFileSync(join(resumedDispatch.directory,"result.txt"),"survived")
  git(resumedDispatch.directory,"add","result.txt")
  git(resumedDispatch.directory,"commit","-qm","result after resuming")
  const submittedHead = git(resumedDispatch.directory,"rev-parse","HEAD")
  child.outcome = "succeeded"
  child.time = {busy:1,idle:2}
  const completed = (await recover("resume",{},"replacement")).steps[0].attempts[1]
  assert.equal(completed.status,"checking")
  assert.equal(completed.head,submittedHead)
  assert.equal(prompts,beforeRecovery+1)
  await recover("accept",{step:job.step,attempt:2,evidence:"Verified recovered commit"},"replacement")
  await recover("close",{},"replacement")

  const uncertainScope = {...scope,run:"uncertain"}
  const uncertain = (action,body={}) => run(action,{...uncertainScope,...body})
  await uncertain("plan",{steps:[steps[0]]})
  loseAcknowledgement = true
  await assert.rejects(uncertain("dispatch",{...job,branch:"fix/delivery-uncertain"}),/Transport closed/)
  const uncertainAttempt = (await uncertain("resume")).steps[0].attempts[0]
  assert.equal(uncertainAttempt.status,"running")
  assert.equal(uncertainAttempt.reason,"delivery-uncertain")
  assert.deepEqual((await uncertain("status")).ready,[])
  await assert.rejects(uncertain("rework",{step:job.step,attempt:1,evidence:"No acknowledgment"}),/finished attempt/)
  assert.equal(prompts,beforeRecovery+2)
  loseAcknowledgement = false
  child.outcome = "failed"
  assert.equal((await uncertain("resume")).steps[0].attempts[0].status,"failed")
  await uncertain("close",{evidence:"Worker subsequently stopped"})

  const rejections = [{status:401},{_tag:"UnauthorizedError"},{status:403},{_tag:"ForbiddenError"},
    {_tag:"InvalidRequestError"},{_tag:"LocationNotFoundError"},{_tag:"SessionNotFoundError"},
    {_tag:"SkillLoadError"},{_tag:"ConflictError"}]
  for (const [index, rejection] of rejections.entries()) {
    const denied = (action,body={}) => run(action,{...scope,run:`denied-${index}`,...body})
    await denied("plan",{steps:[steps[0]]})
    const savedPrompt = ctx.session.prompt
    ctx.session.prompt = async () => { throw Object.assign(Error("Rejected"),rejection) }
    await assert.rejects(denied("dispatch",{...job,branch:`fix/denied-${index}`}),/Rejected/)
    ctx.session.prompt = savedPrompt
    assert.equal((await denied("status")).steps[0].attempts[0].status,"failed",JSON.stringify(rejection))
    await denied("close",{evidence:"Delivery explicitly rejected"})
  }

  // The actual managed tools read project YAML on an isolated Git project.
  const yamlRoot = join(root,".muagba/orchestration")
  mkdirSync(yamlRoot,{recursive:true})
  const yaml = (name, value) => writeFileSync(join(yamlRoot,`${name}.yaml`),value)
  yaml("config","maxPlanSteps: 3\n")
  yaml("execution","maxAttempts: 2\n")
  yaml("review","normalRole: reviewer-deep\nmaxReworkCycles: 1\n")
  yaml("acceptance","reuseVerifiedEvidence: false\n")
  yaml("parallelism","workers: 1\n")
  yaml("reporting","detail: full\nsections: [review, acceptance]\n")
  const yamlRouting = `active: team
presets:
  team:
    profiles:
      standard:
        normal: [p/cheap#high]
      advanced:
        high: [p/deep#high]
      expert:
        high: [p/deep#high]
`
  yaml("routing",yamlRouting)
  const yamlRun = (action,body={}) => run(action,{...body,run:"yaml"})
  const preview = async input => JSON.parse((await tools.muagba_route.execute(input)).content)
  assert.equal((await preview(work)).model.variant,"high")
  rmSync(join(yamlRoot,"routing.yaml"))
  assert.equal((await preview(work)).model.variant,"low") // Other YAML files don't disable legacy model fallback.
  yaml("routing",yamlRouting + "roles:\n  implementation: implementer-deep\n")
  assert.equal((await preview(work)).agent,"implementer-deep")
  yaml("routing",yamlRouting + "roles:\n  implementation: reviewer\n")
  await assert.rejects(preview(work),/routing\.yaml.*implementation/)
  yaml("routing",yamlRouting)
  yaml("acceptance","required: false\n")
  await assert.rejects(preview(work),/acceptance\.yaml.*required/)
  yaml("acceptance","reuseVerifiedEvidence: false\n")
  assert.equal((await preview({kind:"review",risk:[]})).agent,"reviewer-deep")
  assert.equal((await preview({kind:"review",risk:["transactions"]})).agent,"reviewer-deep")
  const review = {id:"review",title:"Review",kind:"review",risk:[],needs:["S03"]}
  const acceptance = {id:"acceptance",title:"Accept",kind:"acceptance",risk:[],needs:["review"]}
  await assert.rejects(yamlRun("plan",{steps:[steps[0],review,acceptance,{...acceptance,id:"extra"}]}),/1–3 steps/)
  const otherStep = {...steps[0],id:"S04",resources:["other.ts"]}
  await yamlRun("plan",{steps:[steps[0],review,acceptance]})
  const parallelScope = {...scope,task:"parallel",run:"yaml"}
  const parallel = async (action, body={}) => JSON.parse((await tools.muagba_run.execute(
    {...parallelScope,action,...body},{sessionID:"unrelated"})).content)
  await parallel("plan",{steps:[otherStep]})
  const legacyFile = join(root,".opencode/routing.json")
  writeFileSync(legacyFile,"{inactive-legacy")
  yaml("routing","presets: [bad]\n")
  await assert.rejects(yamlRun("dispatch",{...job,branch:"fix/yaml-writer"}),/routing\.yaml.*presets/)
  assert.deepEqual((await yamlRun("status")).steps[0].attempts,[])
  yaml("routing",yamlRouting)
  const directSessions = new Map()
  const originalGet = ctx.session.get
  ctx.session.get = args => directSessions.get(args.sessionID) ?? originalGet(args)
  const directCtx = {...ctx, session:{
    get:async ({sessionID}) => directSessions.get(sessionID),
    prompt:async ({sessionID}) => {
      if (sessionID.startsWith("rejected-"))
        throw Object.assign(Error("Rejected"),rejections[Number(sessionID.slice("rejected-".length))])
      directSessions.set(sessionID,{id:sessionID,projectID:"project",time:{busy:1}})
      if (sessionID === "lost") throw Object.assign(Error("Transport closed"),{_tag:"HttpClientError",status:504})
    },
  }}
  const direct = directDispatch(directCtx,root,plugin.engine)
  const launch = id => direct.run(prompt => prompt(id,"read"))
  const start = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const pendingDirect = direct.run(async prompt => {
    entered.resolve()
    await start.promise
    await prompt("background","read")
  })
  await entered.promise
  await assert.rejects(launch("extra"),/limit/)
  await assert.rejects(yamlRun("dispatch",{...job,branch:"fix/yaml-writer"}),/limit/)
  start.resolve()
  await pendingDirect
  const another = directDispatch(directCtx,root)
  await assert.rejects(another.run(async () => assert.fail("started")),/limit/)
  yaml("parallelism","workers: 2\n")
  await assert.rejects(launch("lost"),/Transport closed/)
  await assert.rejects(launch("extra"),/limit/)
  await another.finish("lost")
  yaml("parallelism","workers: 1\n")
  await assert.rejects(launch("extra"),/limit/)
  Object.assign(directSessions.get("background"),{outcome:"succeeded",time:{busy:1,idle:2}})
  await assert.rejects(direct.run(async () => { throw Error("setup failed") }),/setup failed/)
  for (const [index, rejection] of rejections.entries()) {
    await assert.rejects(launch(`rejected-${index}`),/Rejected/)
    assert.deepEqual(plugin.engine.directWorkers(),[],JSON.stringify(rejection))
  }
  await launch("done")
  Object.assign(directSessions.get("done"),{outcome:"interrupted",time:{busy:1,idle:2}})
  const yamlWrite = await yamlRun("dispatch",{...job,branch:"fix/yaml-writer"})
  await assert.rejects(launch("extra"),/limit/)
  const parallelJob = {...job,step:"S04"}
  await assert.rejects(parallel("dispatch",{...parallelJob,branch:"fix/yaml-parallel"}), /limit/)
  await assert.rejects(yamlRun("dispatch",{...job,step:"review",branch:undefined}),/not ready/)
  yaml("routing","presets: [bad]\n")
  await assert.rejects(preview(work),/routing\.yaml.*presets/)
  assert.equal((await yamlRun("status")).steps[0].attempts[0].route.model.variant,"high")
  renameSync(yamlRoot,join(dir,"profiles-removed"))
  renameSync(legacyFile,join(dir,"legacy-removed"))
  const reloaded = managed(ctx,root,async()=>catalog)
  const reloadedScope = {...scope,run:"yaml"}
  assert.throws(() => reloaded.engine.assertManagedDispatch("subagent","boss"),/Use muagba_run/)
  assert.equal(reloaded.engine.control(reloadedScope,"boss","status",{}).steps[0].attempts[0].status,"running")
  writeFileSync(join(yamlWrite.directory,"result.txt"),"yaml result")
  git(yamlWrite.directory,"add","result.txt")
  git(yamlWrite.directory,"commit","-qm","yaml result")
  assert.equal(await reloaded.complete(yamlWrite.sessionID,child),true)
  await yamlRun("accept",{step:"S03",attempt:1,evidence:"verified YAML change"})
  renameSync(join(dir,"profiles-removed"),yamlRoot)
  renameSync(join(dir,"legacy-removed"),legacyFile)
  yaml("routing",yamlRouting)
  // With a higher rework limit, the separate attempts cap still applies.
  yaml("review","normalRole: reviewer-deep\nmaxReworkCycles: 3\n")
  mismatch = true
  for (const attempt of [1,2]) {
    await assert.rejects(parallel("dispatch",{...parallelJob,branch:`fix/yaml-parallel-${attempt}`}),/Unexpected child/)
    await parallel("rework",{step:"S04",attempt,reason:"infrastructure",evidence:"model mismatch"})
  }
  await assert.rejects(parallel("dispatch",{...parallelJob,branch:"fix/yaml-parallel-3"}),/limit/)
  await parallel("close",{evidence:"Attempt limit confirmed"})
  mismatch = false
  yaml("review","normalRole: reviewer-deep\nmaxReworkCycles: 0\n")
  const reviewJob = {step:"review",prompt:"Independent review",base:git(yamlWrite.directory,"rev-parse","HEAD")}
  for (const attempt of [1,2]) {
    const assigned = await yamlRun("dispatch",reviewJob)
    assert.equal(assigned.agent,"reviewer-deep")
    await plugin.complete(assigned.sessionID,child)
    if (attempt === 1) {
      await assert.rejects(yamlRun("rework",{step:"review",attempt,evidence:"done",reason:"infrastructure"}),/rework.*owner/i)
      yaml("review","normalRole: reviewer-deep\nmaxReworkCycles: 1\n")
      await yamlRun("rework",{step:"review",attempt,evidence:"Need a second review"})
    }
    else await assert.rejects(yamlRun("rework",{step:"review",attempt,evidence:"Still unclear"}),/rework.*owner/i)
  }
  await yamlRun("accept",{step:"review",attempt:2,evidence:"independent review passed"})
  const acceptedJob = await yamlRun("dispatch",{...reviewJob,step:"acceptance",prompt:"Check agreed criteria"})
  assert.equal(acceptedJob.agent,"acceptance")
  assert.match(lastPrompt,/Do not reuse previous verification/)
  await plugin.complete(acceptedJob.sessionID,child)
  await yamlRun("accept",{step:"acceptance",attempt:1,evidence:"criteria checked independently"})
  const payload = {summary:{done:"Implemented YAML",checked:"Targeted tests passed"},
    pull_request:"https://github.com/acme/project/pull/42"}
  const detailed = await yamlRun("report",payload)
  assert.equal(detailed.complete,true)
  assert.equal(detailed.handoff.pull_request,payload.pull_request)
  assert.equal(detailed.handoff.summary.done,payload.summary.done)
  assert.match(detailed.handoff.summary.checked,/Targeted tests passed[\s\S]*criteria checked independently/)
  assert.equal(detailed.sections.review[0].attempts.length,2)
  assert.ok(detailed.sections.acceptance)
  yaml("reporting","detail: summary\nsections: []\n")
  const terse = await yamlRun("report",payload)
  assert.deepEqual(terse.sections,{})
  assert.deepEqual(terse.handoff,detailed.handoff)
  const source = readFileSync(new URL("../../skills/run/narta-handoff.js",import.meta.url),"utf8")
  const submit = runInThisContext(`${source}\nsubmitNartaHandoff`)
  const submission = {...terse.handoff,task_id:"2b6f2500-2399-4aea-a0bf-c07bd37a90b9",idempotency_key:"yaml"}
  const handoffResult = await submit({submit_for_review:async input => {
    assert.deepEqual(input,submission)
    throw new Error("Narta: acceptance criterion not confirmed")
  }},[submission])
  assert.equal(handoffResult.complete,false)
  assert.match(handoffResult.results[0].detail,/acceptance criterion not confirmed/)
  await yamlRun("close")
  const batch = (action,body={}) => run(action,{...body,run:"yaml-batch"})
  await batch("plan",{steps:[steps[0],otherStep]})
  const batchResult = await batch("advance",{jobs:[
    {...job,branch:"fix/yaml-batch-1"},
    {...parallelJob,branch:"fix/yaml-batch-2"},
  ]})
  assert.equal(batchResult.filter(item => item.sessionID).length,1)
  assert.match(batchResult.find(item => item.error).error,/limit/)
  child.outcome = "failed"
  await batch("resume")
  await batch("close",{evidence:"Only one concurrent reservation"})
  await test("managed continuation verifies both replies and never reuses a stale receipt", async () => {
    yaml("config","managed: true\nmaxPlanSteps: 3\n")
    const rows = []
    const strict = managed(ctx,root,async()=>catalog,false,root,async()=>rows)
    let execute
    strict.register({add:t=>{if(t.name==="muagba_run") execute=t.execute}})
    const call = async (action,body={}) => JSON.parse((await execute({...scope,run:"strict",action,...body},
      {sessionID:"boss"})).content)
    const saved = ctx.session.prompt
    ctx.session.prompt = async ({id,text,metadata})=>{
      rows.push({type:"user",id,text,metadata},
        {type:"assistant",id:`answer-${id}`,finish:"stop",content:[{type:"text",text:"OK"}]},
        {type:"idle",id:`idle-${id}`,outcome:"succeeded"})
      child.outcome = "succeeded"
    }
    try {
      const system = []
      strict.instruct({system})
      assert.match(system[0].text,/muagba_run/)
      for (const tool of ["subagent","muagba_dispatch","opencode_session_create"])
        assert.throws(()=>strict.before({tool,sessionID:"fresh"}),/muagba_run/)
      strict.before({tool:"read",sessionID:"fresh"})
      const narta = {taskID:"fixture",stepID:"review",round:2}
      const first = await call("start",{...reviewJob,narta,steps:[{...review,needs:[]}]})
      await strict.complete(first.sessionID,child)
      const next = {step:"review",attempt:1,previousDispatch:first.dispatch,prompt:"Explain"}
      const second = await call("continue",next)
      assert.equal(first.sessionID,second.sessionID)
      assert.notEqual(first.dispatch,second.dispatch)
      strict.engine.finish(first.sessionID,"failed","late event")
      rows.splice(4,0,{type:"user",id:"intervention"})
      await strict.complete(first.sessionID,child)
      assert.equal(strict.engine.worker(first.sessionID).attempt.reason,"reconciliation-required")
      rows.splice(4,1)
      const missingRead = {type:"assistant",id:"read-error",finish:"tool-calls",
        content:[{type:"tool",name:"read",state:{status:"error",input:{path:"node_modules"},
          error:{type:"tool.execution",message:"File not found: node_modules"}}}]}
      rows.splice(4,0,missingRead)
      await call("resume")
      const a = strict.engine.worker(first.sessionID).attempt
      assert.equal(a.status,"checking")
      assert.deepEqual(a.dispatches.map(d=>d.state),["answered","answered"])
      await assert.rejects(call("continue",next),/current verified/)
      await call("accept",{step:"review",attempt:1,evidence:"examined both replies"})
      const result = await call("report",payload)
      assert.deepEqual(result.narta,narta)
      assert.deepEqual(result.deliveries.map(d=>d.dispatch),[first.dispatch,second.dispatch])
      assert.match(result.handoff.summary.checked,/круг 2/)
      await call("close",{evidence:"fixture complete"})
      rows.length = 0
      const verify = (action,body={})=>call(action,{...body,run:"verified"})
      await verify("plan",{steps:[{...review,needs:[]},
        {id:"acceptance",kind:"acceptance",risk:[],title:"Acceptance",needs:["review"]}]})
      const checked = await verify("dispatch",reviewJob)
      rows.splice(1,0,missingRead)
      await verify("resume")
      assert.equal(strict.engine.worker(checked.sessionID).attempt.status,"checking")
      await verify("accept",{step:"review",attempt:1,evidence:"reviewed"})
      for (const [attempt,revision] of [[1,base],[2,reviewJob.base]]) {
        rows.length = 0
        const job = await verify("dispatch",{...reviewJob,step:"acceptance",base:revision})
        assert.notEqual(job.sessionID,checked.sessionID)
        await strict.complete(job.sessionID,child)
        const submit = {step:"acceptance",attempt,evidence:"tested"}
        if (attempt === 1) {
          await assert.rejects(verify("accept",submit),/same verified SHA/)
          await verify("rework",{...submit,evidence:"wrong revision"})
        } else assert.equal((await verify("accept",submit)).complete,true)
      }
      const local = await verify("report",{summary:{done:"Local review and acceptance",checked:"Same commit"}})
      assert.equal(local.complete,true)
      assert.equal(local.narta,undefined)
      assert.doesNotMatch(local.handoff.summary.checked,/Narta/)
      assert.deepEqual(local.deliveries.map(d=>d.step),["review","acceptance","acceptance"])
      assert.ok(local.spending)
      await verify("close")
      rows.length = 0
      const stale = (action,body={})=>call(action,{...body,run:"stopped-worker"})
      const old = await stale("start",{...reviewJob,steps:[{...review,needs:[]}]})
      const {epoch} = await stale("stop")
      const close = ()=>stale("close",{epoch,evidence:"cancelled after dispatch"})
      child.time = {busy:1}
      await assert.rejects(close(),/Workers still active/)
      child.time.idle = 2
      rows.splice(1,0,{type:"user",id:"foreign"})
      await assert.rejects(close(),/Workers still active/)
      rows.splice(1,1)
      const closed = await close()
      assert.equal(closed.closed,true)
      assert.equal(closed.complete,false)
      assert.equal(closed.steps[0].attempts[0].sessionID,old.sessionID)
      assert.equal(closed.steps[0].attempts[0].status,"blocked")
      rows.length = 0
      const recovery = (action,body={})=>call(action,{...body,run:"aborted-worker"})
      const interrupted = await recovery("start",{...reviewJob,steps:[{...review,needs:[]}]})
      child.time = {busy:1,idle:2}
      rows.splice(1,0,{id:"aborted",type:"assistant",finish:"error",error:{type:"aborted"},
        content:[{type:"tool",state:{status:"error",input:{},error:{type:"aborted",message:"cancelled"}}}]})
      await strict.complete(interrupted.sessionID,child)
      assert.equal(strict.engine.worker(interrupted.sessionID).attempt.reason,"reconciliation-required")
      child.time = {busy:1}
      const stop = await recovery("stop")
      child.time.idle = 2
      const finish = ()=>recovery("close",{epoch:stop.epoch,evidence:"Q-167: no credit"})
      rows.splice(1,0,{type:"user",id:"foreign"})
      await assert.rejects(finish(),/Workers still active/)
      rows.splice(1,1)
      const recovered = await finish()
      assert.equal(recovered.closed,true)
      assert.equal(recovered.complete,false)
      assert.equal(recovered.steps[0].attempts[0].status,"blocked")
      assert.equal(recovered.steps[0].attempts[0].reason,"run-stopped")
      // The next coordinator must be able to use the sole worker slot
      // after a missed idle notification, without taking over the old run.
      rows.length = 0
      const staleJob = await call("start",{run:"missed-idle",...reviewJob,steps:[{...review,needs:[]}]})
      child.time = {busy:1}
      const stopped = await call("stop",{run:"missed-idle"})
      assert.equal(stopped.steps[0].attempts[0].status,"running")
      coordinators.nextExpert = {...parent}
      const other = async(action,body={})=>JSON.parse((await execute({...scope,task:"next-task",run:"next-expert",action,...body},
        {sessionID:"nextExpert"})).content)
      await other("plan",{steps:[{...review,needs:[]}]})
      await assert.rejects(other("dispatch",reviewJob),/limit/)
      child.time.idle = 2
      const observe = strict.engine.observe
      let collision = false
      strict.engine.observe = (...args)=>{
        if (collision) return observe(...args)
        collision = true
        child.time = {busy:3,idle:2}
        throw Object.assign(new Error("locked"),{code:"EEXIST",path:"execution.lock"})
      }
      try {
        await assert.rejects(other("dispatch",reviewJob),/limit/)
        assert.ok(collision)
        assert.equal(strict.engine.worker(staleJob.sessionID).attempt.status,"running")
      } finally {
        strict.engine.observe = observe
        child.time = {busy:1,idle:2}
      }
      for (const change of ["busy","foreign","idle-changed"]) {
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        const concurrent = managed(ctx,root,async()=>catalog,false,root,async()=>{
          const snapshot = structuredClone(rows)
          entered.resolve()
          await release.promise
          return snapshot
        })
        let launch
        concurrent.register({add:t=>{if(t.name==="muagba_run") launch=t.execute}})
        const delayed = launch({...scope,task:"next-task",run:"next-expert",action:"dispatch",...reviewJob},
          {sessionID:"nextExpert"})
        await entered.promise
        if (change==="busy") child.time = {busy:3,idle:2}
        if (change==="foreign") rows.splice(1,0,{type:"user",id:"foreign"})
        if (change==="idle-changed") child.time = {busy:3,idle:4}
        else {
          const newer = await call("status",{run:"missed-idle"})
          assert.equal(newer.steps[0].attempts[0].status,"running")
        }
        release.resolve()
        await assert.rejects(delayed,/limit/)
        assert.equal(strict.engine.worker(staleJob.sessionID).attempt.status,"running")
        if (change==="foreign") rows.splice(1,1)
        child.time = {busy:1,idle:2}
      }
      rows.splice(1,0,{type:"user",id:"foreign"})
      await assert.rejects(other("dispatch",reviewJob),/limit/)
      rows.splice(1,1)
      const nextJob = await other("dispatch",reviewJob)
      const prior = strict.engine.worker(staleJob.sessionID)
      assert.equal(prior.attempt.status,"blocked")
      assert.equal(prior.attempt.reason,"run-stopped")
      assert.equal(prior.run.coordinator,"boss")
      assert.ok(!prior.run.closed)
      assert.notEqual(nextJob.sessionID,staleJob.sessionID)
      rows.splice(0,3)
      child.time = {busy:1,idle:2}
      const released = await other("stop")
      assert.equal(released.steps[0].attempts[0].status,"blocked")
      await other("close",{epoch:released.epoch,evidence:"stopped without acceptance"})
      await call("close",{run:"missed-idle",epoch:stopped.epoch,evidence:"released after idle"})
      for (const writer of [false,true]) {
        rows.length = 0
        const run = writer ? "stop-before-gate" : "stop-before-finish"
        const start = writer ? {...job,branch:"fix/stop-before-gate",steps:[steps[0]]}
          : {...reviewJob,steps:[{...review,needs:[]}]}
        const task = await call("start",{run,...start})
        const id = task.sessionID
        assert.equal(strict.engine.observe(id,task.dispatch,{outcome:"succeeded",answer:rows[1].id}),true)
        child.time = {busy:3,idle:2}
        const {epoch} = await call("stop",{run})
        if (writer) assert.equal(strict.engine.reserveGate(id,task.dispatch),undefined)
        else strict.engine.finish(id,"checking","read-only",task.base,undefined,task.dispatch)
        assert.equal(strict.engine.worker(id).attempt.status,"running")
        child.time.idle = 4
        const closed = await call("close",{run,epoch,evidence:"stopped after observation"})
        assert.equal(closed.steps[0].attempts[0].status,"blocked")
      }
      for (const outcome of ["failed","interrupted"]) {
        rows.length = 0
        const run = `stopped-${outcome}`
        await call("start",{run,...reviewJob,steps:[{...review,needs:[]}]})
        child.time = {busy:1}
        const {epoch} = await call("stop",{run})
        rows.splice(1,1,{id:"aborted",type:"assistant",finish:"error",error:{type:"aborted"},
          content:[{type:"tool",state:{status:"error",input:{},error:{type:"aborted",message:"cancelled"}}}]})
        rows.at(-1).outcome = child.outcome = outcome
        child.time.idle = 2
        const status = await call("status",{run})
        assert.equal(status.steps[0].attempts[0].status,"blocked")
        assert.equal(status.steps[0].attempts[0].reason,outcome)
        assert.equal(status.complete,false)
        await call("close",{run,epoch,evidence:"terminal failure, no credit"})
      }
    } finally {ctx.session.prompt=saved}
  })
  rmSync(yamlRoot,{recursive:true})
  writeFileSync(legacyFile,JSON.stringify(policy))
  const unrelatedManifest = join(root,".muagba/manifest.json")
  writeFileSync(unrelatedManifest,"{broken")
  assert.equal((await preview(work)).model.variant,"low")
  rmSync(unrelatedManifest)

  const installed = join(dir,"installed")
  const installedProfile = join(installed,".muagba/orchestration")
  mkdirSync(installedProfile,{recursive:true})
  writeFileSync(join(installedProfile,"routing.yaml"),yamlRouting)
  const {version} = JSON.parse(readFileSync(new URL("../../package.json",import.meta.url),"utf8"))
  const installedDefs = orchestrationDefinitions().map(definition => definition.path === "orchestration/review.yaml"
    ? {...definition,defaults:"normalRole: reviewer-deep\nmaxReworkCycles: 1\n"} : definition)
  initializeProjectConfiguration(installed,version,installedDefs)
  const installedTools = {}
  managed(ctx,installed,async()=>catalog).register({add:t=>{installedTools[t.name]=t}})
  assert.equal(JSON.parse((await installedTools.muagba_route.execute(work)).content).model.variant,"high")
  await test("installed orchestration inherits a verified base without a project override",async () => {
    const optionalOverride = join(installedProfile,"review.yaml")
    rmSync(optionalOverride)
    try {
      const {content} = await installedTools.muagba_route.execute({kind:"review",risk:[]})
      assert.equal(JSON.parse(content).agent,"reviewer-deep")
      const installedBase = join(installed,".muagba/defaults/orchestration/review.yaml")
      const originalBase = readFileSync(installedBase,"utf8")
      writeFileSync(installedBase,originalBase.replace("maxReworkCycles: 1","maxReworkCycles: 2"))
      try {
        await assert.rejects(installedTools.muagba_route.execute(work),/review\.yaml.*базовые настройки изменены/)
      } finally { writeFileSync(installedBase,originalBase) }
    } finally { writeFileSync(optionalOverride,"# No overrides\n") }
  })
  writeFileSync(join(installed,".muagba/defaults/orchestration/parallelism.yaml"),"workers: 100\n")
  await assert.rejects(installedTools.muagba_route.execute(work),/parallelism\.yaml.*базовые настройки изменены/)

  const limitedScope = {...scope,task:"limit",run:"active-preset"}
  const limitedWork = [
    {...steps[0],id:"S1"},
    {...steps[0],id:"S2",resources:["other.ts"]},
  ]
  const limitedPolicy = {version:2,active:"limited",presets:{
    limited:{profiles:policy.profiles,limits:{workers:1}},
  }}
  plugin.engine.control(limitedScope,"unrelated","plan",{steps:limitedWork})
  const first = plugin.engine.reserve(limitedScope,"unrelated","S1",limitedPolicy,catalog)
  assert.throws(() => plugin.engine.reserve(limitedScope,"unrelated","S2",limitedPolicy,catalog),/limit/)
  plugin.engine.recoverStart(limitedScope,"unrelated","S1",first.attempt.number)
  assert.equal(plugin.engine.reserve(limitedScope,"unrelated","S2",limitedPolicy,catalog).attempt.status,"starting")

  const switchRoot = join(dir,"switch")
  mkdirSync(join(switchRoot,".opencode"),{recursive:true})
  const named = {version:2,active:"openai",presets:{
    openai:{profiles:{
      fast:{minimal:["p/cheap#low"]},standard:{low:["p/cheap#low"],normal:["p/cheap#low"]},
      advanced:{normal:["p/cheap#low"],high:["p/deep#high"]},expert:{high:["p/deep#high"]},
    },limits:{workers:2}},
    opencode:{profiles:{
      fast:{minimal:["p/cheap#high"]},standard:{low:["p/cheap#high"],normal:["p/cheap#high"]},
      advanced:{normal:["p/cheap#high"],high:["p/deep#high"]},expert:{high:["p/deep#high"]},
    }},
  }}
  writeFileSync(join(switchRoot,".opencode/routing.json"),JSON.stringify(named))
  const switching = managed({location:{project:{id:"project"}}},switchRoot,async()=>catalog)
  const routingTools = {}
  switching.register({add:t=>{routingTools[t.name]=t}})
  const rlist = async (tool,body={}) =>
    JSON.parse((await routingTools[tool].execute(body,{sessionID:"boss"})).content)
  assert.equal((await rlist("muagba_routing",{action:"list"})).active,"openai")
  assert.equal((await rlist("muagba_routing",{action:"show",name:"opencode"})).name,"opencode")
  assert.equal((await rlist("muagba_route",{kind:"implementation",risk:[]})).model.variant,"low")
  await assert.rejects(rlist("muagba_routing",{action:"use",name:"missing"}),/Unknown routing preset/)
  const used = await rlist("muagba_routing",{action:"use",name:"opencode"})
  assert.deepEqual({active:used.active,previous:used.previous},{active:"opencode",previous:"openai"})
  assert.equal(JSON.parse(readFileSync(join(switchRoot,".opencode/routing.json"),"utf8")).active,"opencode")
  assert.equal((await rlist("muagba_route",{kind:"implementation",risk:[]})).model.variant,"high")
  assert.equal((await rlist("muagba_route",{kind:"implementation",risk:[],preset:"openai"})).model.variant,"low")
  const broken = managed({location:{project:{id:"project"}}},switchRoot,async()=>catalog.filter(m=>m.id==="deep"))
  const brokenTools = {}; broken.register({add:t=>{brokenTools[t.name]=t}})
  await assert.rejects(brokenTools.muagba_routing.execute({action:"use",name:"openai"},{sessionID:"boss"}),/No eligible/)
  assert.equal(JSON.parse(readFileSync(join(switchRoot,".opencode/routing.json"),"utf8")).active,"opencode")

  const mixedCatalog = [...catalog,{providerID:"q",id:"other",capabilities:{tools:true},
    variants:[{id:"low"},{id:"high"}],limit:{context:8000}}]
  const mixedTools = managed({location:{project:{id:"project"}}},switchRoot,async()=>mixedCatalog)
  const admin = {}; mixedTools.register({add:t=>{admin[t.name]=t}})
  const arun = async (body={}) => JSON.parse((await admin.muagba_routing.execute(body,{sessionID:"boss"})).content)
  const mixedProfiles = {
    fast:{minimal:["p/cheap#low"]},
    standard:{low:["p/cheap#low"],normal:["p/cheap#high","q/other#high"]},
    advanced:{normal:["p/cheap#high"],high:["p/deep#high"]},
    expert:{high:["q/other#high"]},
  }
  const added = await arun({action:"add",name:"mixed",profiles:mixedProfiles})
  assert.equal(added.active,"opencode")
  assert.equal(added.preset.profiles.expert.high[0],"q/other#high")
  assert.deepEqual((await arun({action:"show",name:"mixed"})).providers,["p","q"])
  assert.equal((await arun({action:"list"})).presets.some(p=>p.name==="mixed" && p.active===false),true)
  await assert.rejects(arun({action:"add",name:"mixed",profiles:mixedProfiles}),/already exists/)
  await assert.rejects(arun({action:"add",name:"bad",profiles:{fast:{minimal:["p/cheap#missing"]}}}),/Invalid routing preset/)
  const edited = await arun({action:"edit",name:"mixed",description:"смешанный",
    profiles:{fast:{minimal:["q/other#low"]}},limits:{workers:4}})
  assert.equal(edited.preset.description,"смешанный")
  assert.deepEqual(edited.preset.profiles.fast.minimal,["q/other#low"])
  assert.deepEqual(edited.preset.profiles.standard.normal,["p/cheap#high","q/other#high"])
  assert.equal(edited.preset.limits.workers,4)
  await assert.rejects(arun({action:"delete",name:"mixed"}),/confirm: true/)
  await assert.rejects(arun({action:"delete",name:"opencode",confirm:true}),/active preset/)
  assert.equal((await arun({action:"delete",name:"mixed",confirm:true})).deleted,"mixed")
  assert.equal((await arun({action:"list"})).presets.some(p=>p.name==="mixed"),false)

  const answers = [{name:"wizard"}]
  for (let i=0;i<6;i++) answers.push({provider:"p"},{model:"cheap"},{variant:"low"})
  let sequence = 0, formNumber = 0
  const pending = new Map()
  const formCtx = {location:{project:{id:"project"}},session:{form:{
    create: async ({fields,title}) => {
      const id = `form-${++formNumber}`
      pending.set(id,{fields,title,answer:answers[sequence++]})
      return {id}
    },
    get: async ({formID}) => ({state:{status:"answered",answer:pending.get(formID).answer}}),
    cancel: async () => {},
  }}}
  const wizards = managed(formCtx,switchRoot,async()=>catalog)
  const wizardTools = {}; wizards.register({add:t=>{wizardTools[t.name]=t}})
  const wrun = async (body={}) => JSON.parse((await wizardTools.muagba_routing.execute(body,{sessionID:"sess"})).content)
  const created = await wrun({action:"add",interactive:true})
  assert.equal(created.preset.name,"wizard")
  assert.deepEqual(created.preset.profiles.fast.minimal,["p/cheap#low"])
  assert.equal(sequence,19)
  // Interactive edit replaces the primary model and saves through the menu.
  sequence = 0
  const editAnswers = [
    {target:"slot:fast.minimal"},{action:"replace"},
    {provider:"p"},{model:"deep"},{variant:"high"},{target:"save"},
  ]
  answers.length = 0; answers.push(...editAnswers)
  const editedWizard = await wrun({action:"edit",interactive:true,name:"wizard"})
  assert.deepEqual(editedWizard.preset.profiles.fast.minimal,["p/deep#high"])
  assert.equal(sequence,6)
  sequence = 0; answers.length = 0; answers.push({confirm:"delete"})
  const deletedWizard = await wrun({action:"delete",interactive:true,name:"wizard"})
  assert.equal(deletedWizard.deleted,"wizard")
} finally { rmSync(dir,{recursive:true,force:true}) }
