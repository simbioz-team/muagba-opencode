import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,copyFileSync,existsSync,symlinkSync} from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import test from "node:test"
import {guardsOff,whenGuarded} from "../../src/config.ts"
import {readPermissionRules} from "../../src/permissions-config.ts"
import {dispatchForLocation} from "../../src/branches.ts"
import {guardShell,policyHook,registerGuardControl} from "../../src/permissions/guard-control.ts"

const repo=resolve(import.meta.dirname,"../..")
test("guard switch requires a fresh owner decision, including while off", async t=>{
  const root=mkdtempSync(join(tmpdir(),"guards-control-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,".opencode"))
  writeFileSync(join(root,".opencode/muagba-guards-off"),"")
  const hooks={}, hook=(name,fn)=>{hooks[name]=fn}
  let accept=false, count=0
  await registerGuardControl({tool:{hook},permission:{hook,assert:async request=>{
    const event={...request,effect:"allow"}
    hooks.evaluate(event)
    assert.equal(event.effect,"ask")
    assert.deepEqual(event.save,[])
    count++
    if (!accept) throw Error("rejected")
  }}},root)
  const source={id:"call",messageID:"message",type:"tool"}
  const input={command:"guards on"}
  const call={...source,sessionID:"session",tool:"shell",input}
  const evaluate=(command,effect="allow",id=source.id)=>{
    const e={source:{...source,id},sessionID:"session",action:"shell",resources:[command],effect}
    hooks.evaluate(e)
    return e.effect
  }
  await assert.rejects(hooks["execute.before"](call),/rejected/)
  accept=true
  await hooks["execute.before"](call)
  assert.equal(evaluate("guards off"),"ask")
  assert.equal(evaluate("guards on","allow","other"),"ask")
  assert.equal(evaluate("guards on","deny"),"deny")
  assert.equal(evaluate("guards on","ask"),"allow")
  assert.equal(evaluate("guards on"),"ask")
  assert.equal(count,2)
  for (const command of ["./.opencode/guards on && pwd","python3 scripts/guards_switch.py on","pwd && guards on"]) {
    assert.equal(evaluate(command),"ask")
    assert.equal(guardShell({command,cwd:root},root,repo),false)
  }
  assert.equal(evaluate("./.opencode/guards status"),"allow")
  const message="git commit -m 'document guards off' -- docs/example.md"
  assert.equal(evaluate(message),"allow")
  assert.equal(evaluate(message,"deny"),"deny")
  assert.equal(evaluate(message+" && guards off"),"ask")
  const search = "rg 'guards off|guards on' docs/example.md"
  assert.equal(evaluate(search),"allow")
  assert.equal(evaluate(search+" | head -10"),"allow")
  assert.equal(evaluate(search+" -n | head -10"),"allow")
  assert.equal(evaluate(search+" -C2 | grep -E 'rg |literalSearch' | head -10"),"allow")
  assert.equal(evaluate(search+" -C2 | grep -E 'rg' && guards off"),"ask")
  assert.equal(evaluate(search+" -n && guards off"),"ask")
  assert.equal(evaluate(search+" && guards off"),"ask")
  assert.equal(evaluate(search+" --pre other"),"ask")
  const report = "python3 - <<'PY'\nprint('guards off marker', 'muagba-guards-off' in text)\nPY"
  assert.equal(evaluate(report),"allow")
  for (const prefix of ["","STATIC=1 "]) for (const quote of ["'",'"']) {
    const example = prefix + report.replaceAll("'guards off marker'",quote+"guards off marker"+quote)
      .replaceAll("'muagba-guards-off'",quote+"muagba-guards-off"+quote)
    assert.equal(evaluate(example),"allow")
    assert.equal(evaluate(example+"\nguards on"),"ask")
    assert.equal(evaluate(example.replace(" in text", ".touch()")),"ask")
  }
  assert.equal(evaluate(report + "\nguards off"),"ask")
  assert.equal(evaluate(report.replace("print", "os.system").replace(" off marker"," off")),"ask")
  assert.equal(evaluate(search+" $(guards off)"),"ask")
  assert.equal(evaluate('git commit -m "$(guards off)" -- docs/example.md'),"ask")
  assert.equal(guardShell({command:"guards on",cwd:join(root,"sub")},root,repo),false)
  assert.throws(()=>execFileSync(join(repo,"scripts/guards_switch.py"),["-c","guards on; pwd"],{cwd:root}))
  assert.equal(guardsOff(root),true)
  await policyHook(root,assert.fail)(call)
})

test("nested checkout keeps its own guards mode across parent switches", t=>{
  const root=mkdtempSync(join(tmpdir(),"guards-nested-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const child=join(root,"nested")
  const git=(...args)=>execFileSync("git",args,{cwd:root,stdio:"pipe"})
  git("init","-q")
  git("-c","user.name=test","-c","user.email=t@t","commit","-qm","init","--allow-empty")
  git("worktree","add","--detach",child)
  const config=join(root,"opencode.jsonc"), local=join(child,"opencode.jsonc")
  const fixture=`{"permissions":[
    // muagba:начало обязательных запретов
    {"action":"fixture","resource":"*","effect":"deny"},
    // muagba:конец
    {"action":"fixture","resource":"exception","effect":"allow"}
  ]}`
  writeFileSync(config,fixture)
  const run=(cwd,state)=>execFileSync("python3",[join(repo,"scripts/guards_switch.py"),state],
    {cwd,stdio:"pipe",env:{...process.env,XDG_CONFIG_HOME:join(root,"empty")}})
  const rules=()=>readPermissionRules(readFileSync(local,"utf8"))
  run(root,"off")
  assert.deepEqual(rules(),readPermissionRules(fixture))
  assert.equal(guardsOff(child),false)
  run(child,"off")
  const expected=readPermissionRules(fixture.replace("deny","allow"))
  assert.deepEqual(rules(),expected)
  run(root,"on")
  assert.deepEqual(rules(),expected)
  assert.equal(guardsOff(child),true)
  run(child,"on")
  assert.equal(existsSync(local),false)
  symlinkSync(config,local)
  assert.throws(()=>run(root,"off"))
  assert.equal(guardsOff(root),false)
  assert.equal(readFileSync(config,"utf8"),fixture)
})

test("guards off removes only generated permissions in one checkout; on restores exact bytes", async t=>{
  const tmp=mkdtempSync(join(tmpdir(),"guards-worktree-"))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const main=join(tmp,"main"), sibling=join(tmp,"linked")
  const git=(...args)=>execFileSync("git",args,{cwd:tmp,stdio:"pipe"})
  git("init","-q",main)
  git("-C",main,"-c","user.name=test","-c","user.email=test@example.org","commit","-qm","init","--allow-empty")
  git("-C",main,"worktree","add","--detach",sibling)
  const config=root=>join(root,"opencode.jsonc")
  const fixture=`{"permissions":[
    // muagba:начало базовых разрешений
    {"action":"shell","resource":"*","effect":"ask"},
    // muagba:конец
    {"action":"shell","resource":"user","effect":"ask"},
    {"action":"read","resource":"user","effect":"deny"},
    {"action":"narta_*","resource":"*","effect":"allow"},
    // muagba:начало обязательных запретов
    {"action":"narta_*","resource":"*","effect":"deny"},
    // muagba:конец
  ]}`.replaceAll("\n","\r\n")
  for (const root of [main,sibling]) {
    mkdirSync(join(root,".opencode"))
    copyFileSync(join(repo,"template/.opencode/guards"),join(root,".opencode/guards"))
    writeFileSync(join(root,".opencode/plugin-root"),`echo "${repo}"\n`)
    writeFileSync(config(root),fixture)
  }
  const run=(cwd,state)=>execFileSync("bash",[".opencode/guards",state],{cwd,encoding:"utf8"})
  const hook=whenGuarded(sibling,event=>{event.effect="deny"})
  run(sibling,"off")
  run(sibling,"off")
  assert.equal(guardsOff(main),false)
  assert.equal(guardsOff(sibling),true)
  const dispatch = projectDir=>dispatchForLocation({projectDir,agent:"reviewer",branch:"personal",pluginRoot:repo})
  assert.equal(dispatch(sibling).branch,"personal")
  assert.throws(()=>dispatch(main))
  assert.match(run(main,"status"),/действуют/)
  assert.match(run(sibling,"status"),/сняты/)
  assert.equal(readFileSync(config(main),"utf8"),fixture)
  assert.deepEqual(readPermissionRules(readFileSync(config(sibling),"utf8")),readPermissionRules(fixture).slice(1,-1))
  for (const effect of ["allow","ask","deny"]) {
    const event={effect}
    await hook(event)
    assert.equal(event.effect,effect)
  }
  run(main,"off")
  run(sibling,"on")
  assert.equal(guardsOff(main),true)
  assert.equal(guardsOff(sibling),false)
  const event={effect:"allow"}
  await hook(event)
  assert.equal(event.effect,"deny")
  assert.equal(readFileSync(config(sibling),"utf8"),fixture)
  run(main,"on")
  assert.equal(readFileSync(config(main),"utf8"),fixture)
  const raw=readFileSync(join(repo,"template/opencode.jsonc"),"utf8")
  writeFileSync(config(main),raw)
  run(main,"off")
  assert.deepEqual(readPermissionRules(readFileSync(config(main),"utf8")),[])
  run(main,"on")
  assert.equal(readFileSync(config(main),"utf8"),raw)
})
