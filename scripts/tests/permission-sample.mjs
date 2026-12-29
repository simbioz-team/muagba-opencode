// Offline comparison only. Never run commands from an OpenCode transcript.
// Usage: node scripts/tests/permission-sample.mjs safe.md opencode.db project-root
import {DatabaseSync} from "node:sqlite"
import {readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import {permissionSupply} from "../../src/permissions/update.ts"
import {readPermissionRules} from "../../src/permissions-config.ts"
import {permissionMatches,shellParts} from "../../src/policy.ts"
import {fileListStages,policyForLaunch,resolveOperation} from "../../src/permissions/decision.ts"
import reasons from "./permission-exceptions.json" with {type:"json"}

const [report,file,project]=process.argv.slice(2)
if (!project) throw Error("Provide safe.md, opencode.db and project root")
const sample=new Map()
for (const line of readFileSync(report,"utf8").split("\n")) {
  const m=/^\| (\d+) \|.*\| (per_\w+) \|$/.exec(line)
  if (!m) continue
  if (sample.has(m[2])) throw Error("Duplicate request")
  sample.set(m[2],Number(m[1]))
}
if (!sample.size || new Set(sample.values()).size!==sample.size) throw Error("Invalid sample")
const events=new Map()
for (const dir of [".opencode/logs",".muagba/runtime/logs"]) {
  for (const line of readFileSync(join(project,dir,"agents.jsonl"),"utf8").split("\n").filter(Boolean)) {
    const r=JSON.parse(line)
    if (r.event==="wait" && sample.has(r.request_id)) events.set(r.request_id,r)
  }
}
const db=new DatabaseSync(file,{readOnly:true})
const lookup=db.prepare(`SELECT json_extract(data,'$.state.input.command') command,
  json_extract(data,'$.state.input.code') code FROM session_part
  WHERE session_id=? AND call_id=? AND type='tool'`)
const supply=permissionSupply(resolve(import.meta.dirname,"../.."),[])
const rules=readPermissionRules(supply.template)
const root=mkdtempSync(join(tmpdir(),"permission-sample-"))
try {
  for(const name of ["base","roles/build","day"]){
    const dir=join(root,".muagba/defaults/permissions")
    mkdirSync(join(dir,"roles"),{recursive:true})
    writeFileSync(join(dir,name+".yaml"),supply.layers.get(name))
  }
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\n")
  const {layers}=policyForLaunch(root,"day")
  if (!layers) throw Error("Cannot load supplied policy")
  const seen=new Map()
  const expected=new Set(Object.values(reasons).flat())
  const totals={allow:0,ask:0,deny:0,unknown:0}
  console.log("№ | Проверка правил без исполнения | Источник")
  console.log("---:|---|---")
  for (const [id,n] of sample) {
    const event=events.get(id)
    const input=event && lookup.get(event.session_id,event.call_id)
    const key=event && JSON.stringify([event.session_id,event.call_id,event.action.startsWith("narta")?id:null])
    if (key && seen.has(key)) {
      console.log(`${n} | тот же вызов №${seen.get(key)} | повтор`)
      continue
    }
    if (key) seen.set(key,n)
    let action=event?.action
    if (["muagba_project_operation","muagba_unlisted"].includes(action)) {
      const tools=[...String(input?.code).matchAll(/\btools\.(muagba_\w+|opencode\.worktree_list)\s*\(/g)]
      action=input?.command ? "shell" : tools.length===1 ? tools[0][1].replace(".","_") : undefined
    }
    let effect="unknown", source="нет точного соответствия"
    if (input && action && (action!=="shell" || input.command)) {
      const stages=action==="shell" ? shellParts(input.command) ?? fileListStages(input.command) ?? [input.command] : ["*"]
      const decision=await resolveOperation(layers,action,action==="shell"?[input.command]:stages,"build",undefined,true)
      const native=stages.map(s=>rules.findLast(r=>permissionMatches(r.action,action)&&permissionMatches(r.resource,s,true)))
      const effects=native.map(r=>r?.effect??"ask")
      if (decision.trace.length) effects.push(decision.effect)
      effect=effects.includes("deny")?"deny":effects.includes("ask")?"ask":"allow"
      source=decision.trace.length && decision.effect===effect ? "MUAGBA" :
        native.some(r=>r?.action==="*" && r.effect===effect)?"OpenCode: общее правило":"OpenCode: правило инструмента"
    }
    totals[effect]++
    if (effect==="ask" && !expected.delete(n)) {
      // The offline matcher is conservative. Require a successful replay
      // for every additional prompt, including stdin-only sed filters.
      source+="; требуется живой прогон"
      process.exitCode=1
    }
    console.log(`${n} | ${effect} | ${source}`)
  }
  console.log("\n",JSON.stringify({requests:sample.size,...totals}))
  if (totals.unknown || totals.deny || expected.size || sample.size!==137) process.exitCode=1
} finally {
  db.close()
  rmSync(root,{recursive:true,force:true})
}
