import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,copyFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import test from "node:test"
import {guardsOff,whenGuarded} from "../../src/config.ts"
import {readPermissionRules} from "../../src/permissions-config.ts"
import {dispatchForLocation} from "../../src/branches.ts"

const repo=resolve(import.meta.dirname,"../..")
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
