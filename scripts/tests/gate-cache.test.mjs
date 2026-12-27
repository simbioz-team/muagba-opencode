import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {gateCache} from "../../src/gate-cache.ts"
import {runGate} from "../../src/gate.ts"

const pass = {ok:true, timedOut:false, code:0, output:"", durationMs:1}

function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(),"gate-cache-"))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root = join(tmp,"root")
  const sibling = join(tmp,"other")
  const git = (...args)=>execFileSync("git",["-C",root,...args])
  const put = (name,value)=>writeFileSync(join(root,name),value)
  mkdirSync(join(root,".opencode"),{recursive:true})
  put(".opencode/check.sh","exit 0\n")
  put(".gitignore","vendor/\n.local\n.opencode/logs/\n")
  put("tracked","base")
  git("init","-q")
  git("add",".")
  git("-c","user.name=test","-c","user.email=t@example.org","commit","-qm","fixture")
  git("worktree","add","-q","--detach",sibling,"HEAD")
  const cache=gateCache()
  const check=(event="Stop",dir=root,run=async()=>pass,always=false)=>cache(dir,event,5000,always,run)
  return {root,sibling,put,check}
}

test("unchanged clean tree reuses only the same checkout, event and inputs", async t=>{
  const {root,sibling,put,check}=fixture(t)
  assert.equal((await check()).cached,false)
  assert.equal((await check("Stop",root,()=>assert.fail("duplicate"))).cached,true)
  assert.equal((await check("Stop",sibling)).cached,false)
  assert.equal((await check("SubagentStop")).cached,false)
  assert.equal((await check("SubagentStop")).cached,true)
  put(".local","new configuration")
  assert.equal((await check("SubagentStop")).cached,false)
  mkdirSync(join(root,"vendor"))
  put("vendor/dep","one")
  assert.equal((await check()).cached,false)
  assert.equal((await check()).cached,true)
  put("vendor/dep","two")
  assert.equal((await check()).cached,false)
})

for (const name of ["tracked","untracked"]) {
  test(`second edit of ${name} cannot reuse a pass`,async t=>{
    const {put,check}=fixture(t)
    put(name,"first")
    assert.equal((await check()).cached,false)
    put(name,"other")
    assert.equal((await check()).cached,false)
  })
}

test("intervening edit and late completion cannot publish success",async t=>{
  const {root,put,check}=fixture(t)
  const edited=await check("Stop",root,async()=>{put(".local","changed");return pass})
  assert.equal(edited.result.skipped,true)
  assert.equal((await check()).cached,false)
  const stale=await check("Stop",root,async()=>{
    await check("Stop",root,async()=>({...pass,ok:false,code:1}))
    return pass
  },true)
  assert.equal(stale.result.skipped,true)
  assert.equal((await check()).cached,false)
  await check("Stop",root,async()=>({...pass,ok:false,timedOut:true}),true)
  assert.equal((await check()).cached,false)
})

test("missing and unconfigured check scripts cannot establish a green result",async t=>{
  const {root,put,check}=fixture(t)
  const script=join(root,".opencode/check.sh")
  put(".opencode/check.sh","echo 'check.sh: проверка кода ещё не настроена (этап Э6) — гейта нет.'\n")
  for (const exists of [true,false]){
    if (!exists) rmSync(script)
    const outcome=await check("Stop",root,()=>runGate(root,"Stop",5000))
    assert.equal(outcome.result.skipped,true)
    assert.equal(outcome.result.ok,false)
  }
})
