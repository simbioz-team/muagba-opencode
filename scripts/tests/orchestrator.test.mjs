import assert from "node:assert/strict"
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {execFileSync} from "node:child_process"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {orchestration} from "../../src/orchestration.ts"
import {route} from "../../src/routing.ts"
import {managed} from "../../src/managed.ts"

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
  let e = orchestration(dir)
  const scope = {task:"T",assignment:"A",run:"R"}
  const steps = ["S03","S03.01","S03.02"].map((id,i) => ({
    id,title:id,...work,parent:i ? "S03": undefined,needs:i ? ["S03"] : [],
  }))
  const control = (action,input={}) => e.control(scope,"boss",action,input)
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
  const parent = {projectID:"project",location:{directory:root},permissions:[{action:"shell",resource:"push",effect:"deny"}]}
  const coordinators = {
    boss:parent,
    replacement:{...parent},
    unrelated:{...parent},
    occupied:{...parent},
    otherLocation:{...parent,location:{directory:dir}},
  }
  let child, sessions = 0, prompts = 0, mismatch = true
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
      prompt:async()=>{
        prompts++
        if (loseAcknowledgement) throw new Error("Transport closed")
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
