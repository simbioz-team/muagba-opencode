import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import test from "node:test"
import {registerConnectionPermissions,connectionGuard} from "../../src/permissions/connection-hooks.ts"
import {mcpIdentity} from "../../src/permissions/connection-rules.ts"
import {permissionSupply,updatePlan} from "../../src/permissions/update.ts"

test("linked checkout uses only the approved launcher; overrides and changed pins cannot inherit it",async t=>{
  const tmp=mkdtempSync(join(tmpdir(),"worktree-mcp-"))
  const main=join(tmp,"main"),root=join(tmp,"tree"),other=join(tmp,"other")
  const old=process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME=join(tmp,"state")
  t.after(()=>{
    if (old===undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME=old
    rmSync(tmp,{recursive:true,force:true})
  })
  const git=(...args)=>execFileSync("git",args,{cwd:tmp,stdio:"pipe"})
  git("init","-q",main)
  git("-C",main,"-c","user.name=test","-c","user.email=test@example.org","commit","-qm","init","--allow-empty")
  git("-C",main,"worktree","add","--detach",root)
  mkdirSync(other)
  const name="narta-agent",action=name+"_update_task",launcher=join(tmp,"agent.py")
  writeFileSync(launcher,"")
  const approved={type:"local",command:["python3","-I",launcher,name],codemode:true}
  const global={type:"local",command:["uv","run","adapter"],codemode:true}
  const template=readFileSync(new URL("../../template/opencode.jsonc",import.meta.url),"utf8")
  const set=config=>writeFileSync(join(main,"opencode.jsonc"),template.replace("{",`{"mcp":{"servers":{"${name}":${JSON.stringify(config)}}},`))
  set(approved)
  async function load(directory=root,initial=global) {
    const definitions=new Map([[name,initial]])
    definitions.list=()=>[...definitions]
    const resolve=await registerConnectionPermissions({
      mcp:{transform:cb=>cb(definitions),list:async()=>({data:[{name,status:{status:"connected"}}]})},
      plugin:{list:async()=>({data:[]})},command:{transform:cb=>cb({add:()=>{}})},
    },directory,main,[])
    return [definitions.get(name), (await connectionGuard(resolve)(action,["*"]))?.effect]
  }
  assert.deepEqual((await load())[0],global)
  const supply=permissionSupply(resolve(import.meta.dirname,"../.."),[
    {kind:"mcp",name,identity:mcpIdentity(main,approved),canAllow:true,fallback:"allow"},
  ])
  updatePlan(main,supply).apply()
  assert.deepEqual(await load(),[approved,"allow"])
  assert.deepEqual(await load(),[approved,"allow"])
  assert.deepEqual(await load(other),[global,"ask"])
  const disabled={...global,disabled:true}
  assert.deepEqual((await load(root,disabled))[0],disabled)
  set({...approved,command:["python3","-I",launcher,"different"]})
  assert.deepEqual(await load(),[global,"ask"])
  set(approved)
  mkdirSync(join(root,".opencode"))
  const local=join(root,".opencode/opencode.jsonc")
  writeFileSync(local,JSON.stringify({mcp:{servers:{[name]:global}}}))
  assert.deepEqual(await load(),[global,"ask"])
  writeFileSync(local,"{}")
  const pin=join(main,".muagba/defaults/permissions/mcp/narta-agent.yaml")
  writeFileSync(pin,readFileSync(pin,"utf8")+"# changed\n")
  assert.deepEqual(await load(),[global,"ask"])
})
