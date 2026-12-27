import assert from "node:assert/strict"
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {runGate} from "../../src/gate.ts"

test("the turn gate starts at the first step, never credits a resumed run",async t=>{
  const root = mkdtempSync(join(tmpdir(),"muagba-gate-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,".opencode"))
  const script=join(root,".opencode/check.sh")
  writeFileSync(script, "exit 0\n")
  const result=await runGate(root,"Stop",5000,async (_path,options)=>{
    assert.equal(options.env.MUAGBA_CHECK_RESUME,"")
    return {code:0, timedOut:false, stdout:"==> unit (пропущено: зелёное в прошлом прогоне)\n", stderr:""}
  })
  assert.equal(result.skipped,true)
  assert.equal(result.ok,false)
  writeFileSync(script,"echo 'Нет применимых проверок.'\n")
  const empty=await runGate(root,"Stop",5000)
  assert.equal(empty.skipped,true)
  assert.equal(empty.ok,false)
  writeFileSync(script,"echo 'check.sh: проверка кода ещё не настроена (этап Э6) — гейта нет.'\n")
  for (const exists of [true,false]){
    if (!exists) rmSync(script)
    const outcome=await runGate(root,"SubagentStop",5000)
    assert.equal(outcome.skipped,true)
    assert.equal(outcome.ok,false)
  }
})
