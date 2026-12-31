import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import fs from "node:fs"
import {tmpdir} from "node:os"
import {join,resolve} from "node:path"
import test from "node:test"
import {activeTemplate,permissionSupply,updatePlan} from "../../src/permissions/update.ts"
import {registerPermissionUpdate} from "../../src/permissions/update-command.ts"
import {generated,readPermissionRules,renderPermissions} from "../../src/permissions-config.ts"
import {shellRule} from "../../src/policy.ts"
import {connectionPermissions} from "../../src/permissions/connection-rules.ts"
import {readSafe} from "../../src/configuration/update-store.ts"
import {initializeProjectConfiguration,readProjectManifest} from "../../src/configuration/index.ts"
import {planFrame} from "../../src/updates/frame.ts"
import {projectConfigurationProposal} from "../../src/updates/project-configuration.ts"
import {generalConfiguration,mechanisms} from "../../src/configuration/general.ts"
import {checkOrchestration,orchestrationDefinitions,readOrchestrationSettings} from "../../src/orchestration/configuration.ts"
import {checksConfigurationDefinitions} from "../../src/checks/setup.ts"
import {loadLayers} from "../../src/permissions/layers.ts"
import {available,selectNumbers,selectPermissionChanges,formatRows,ruleRows} from "../../src/permissions/update-rows.ts"

const pluginRoot = resolve(import.meta.dirname,"../..")

test("legacy MCP and imported project grants: explicit removal preserves unrelated settings",t=>{
  const {root,write,supply}=fixture(t)
  const path=".opencode/mcp-permissions/doc_server/opencode.jsonc"
  fs.mkdirSync(join(root,".opencode/mcp-permissions/doc_server"),{recursive:true})
  const original='{"permissions":[{"action":"doc_server_get","resource":"*","effect":"deny"}], "//":"keep"}'
  write(path,original)
  const profile=".opencode/permissions.json"
  const policy={version:1,profiles:[{roles:["build"],tools:["doc_server_get","doc_server_list"]}]}
  write(profile,JSON.stringify(policy))
  supply.remove=[{doc_server_get:"*"},{tool:"doc_server_get"}]
  const p=updatePlan(root,supply)
  const selected=p.display().filter(r=>r.after==="—")
  assert.equal(selected.length,2)
  p.commit(false,new Set(selected))
  assert.deepEqual(JSON.parse(readSafe(root,path)),{permissions:[],"//":"keep"})
  assert.deepEqual(JSON.parse(readSafe(root,profile)),{version:1,profiles:[{roles:["build"],tools:["doc_server_list"]}]})
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,path),original)
  assert.equal(readSafe(root,profile),JSON.stringify(policy))
})

test("changing deny to ask across a generated boundary replaces one rule without remove",t=>{
  const {root,write,supply}=fixture(t)
  write("opencode.jsonc",'{"permissions":[]}')
  const rules=[{action:"shell",resource:"fixture",effect:"deny"}]
  supply.template=JSON.stringify({permissions:rules})
  const first=updatePlan(root,supply)
  first.commit(false,new Set(first.display().filter(available)))
  rules[0].effect="ask"
  supply.template=JSON.stringify({permissions:rules})
  const plan=updatePlan(root,supply)
  assert.deepEqual(plan.display().filter(available).map(r=>[r.before,r.after]),[["deny","ask"]])
  plan.apply()
  assert.deepEqual(readPermissionRules(readSafe(root,"opencode.jsonc")),rules)
  assert.equal(updatePlan(root,supply).pending,false)
})

test("accepting the first duplicate removal preserves rejection of the remaining occurrence",t=>{
  const {root,write,supply}=fixture(t)
  const path=".muagba/permissions/base.yaml"
  write(path,"version: 1\ndeny: [{edit: duplicate}, {edit: duplicate}]\n")
  supply.remove=[{edit:"duplicate"}]
  const plan=updatePlan(root,supply)
  const removed=plan.display().filter(r=>r.path===path)
  plan.commit(false,new Set([removed[0]]))
  assert.equal(readSafe(root,path).match(/duplicate/g).length,1)
  assert.equal(updatePlan(root,supply).pending,false)
  supply.remove=[{edit:"duplicate",effect:"allow"}]
  assert.throws(()=>updatePlan(root,supply),/remove/)
})

test("remove is exact, covers duplicate user rules, computes remaining effects and restores bytes",t=>{
  const {root,write,supply}=fixture(t)
  const project=".muagba/permissions/base.yaml", personal=".muagba/local/permissions.yaml"
  const json=".opencode/permissions.json"
  fs.mkdirSync(join(root,".opencode"))
  write(json,JSON.stringify({version:2,allow:["docker *"],ask:[],deny:["docker logs *","shell:docker logs *"]}))
  write(project,'version: 1\nask: [{shell: "docker *"}]\ndeny: [{shell: "docker logs *"}, {shell: "docker logs a"}]\n')
  write(personal,'version: 1\nallow: [{shell: "docker logs *"}, {shell: "docker logs *"}]\n')
  const custom={action:"shell",resource:"docker logs *",effect:"deny"}
  write("opencode.jsonc",renderPermissions(JSON.stringify({permissions:[custom,custom]}),readPermissionRules(supply.template),[]))
  const originals=[project,personal,json,"opencode.jsonc"].map(path=>[path,readSafe(root,path)])
  supply.remove=[{shell:"docker logs *"},{shell:"absent"}]
  const plan=updatePlan(root,supply)
  const removed=plan.display().filter(r=>r.after==="—")
  assert.equal(removed.length,8)
  assert.equal(new Set(removed.map(r=>r.key)).size,8)
  assert.ok(removed.every(r=>r.outcome && (r.conflict || r.label.startsWith("База"))))
  assert.match(formatRows(removed).join("\n"),/🟣 ~~shell docker logs \*~~.*итог: ask.*расширение/)
  for (const [file,original] of originals) assert.equal(readSafe(root,file),original)
  plan.commit(false,new Set(removed))
  for (const [file] of originals) assert.doesNotMatch(readSafe(root,file),/docker logs \*/)
  assert.equal(loadLayers(root,"day").decide("shell","docker logs a").effect,"deny")
  assert.equal(loadLayers(root,"night").decide("shell","docker logs b").effect,"ask")
  assert.equal(updatePlan(root,supply).pending,false)
  updatePlan(root,supply,true).apply()
  for (const [file,original] of originals) assert.equal(readSafe(root,file),original)
})

test("declines belong to individual delivered rules, not to the package version",t=>{
  const {root,supply}=fixture(t)
  const file=".muagba/defaults/permissions/base.yaml"
  supply.layers.set("base","version: 1\nask: [{shell: test}]\n")
  const p=updatePlan(root,supply)
  assert.throws(()=>p.apply(true,true),/подтверждения/)
  p.commit(false,new Set())
  supply.version="9.0.0"
  assert.equal(updatePlan(root,supply).pending,false)
  supply.layers.set("base","version: 1\nask: [{shell: test}, {shell: other}]\n")
  const next=updatePlan(root,supply)
  const fresh=next.display().filter(r=>available(r)&&!r.declined)
  assert.deepEqual(fresh.map(r=>r.label),["shell other"])
  next.commit(false,new Set(fresh))
  assert.doesNotMatch(readSafe(root,file),/test/)
  assert.equal(updatePlan(root,supply).pending,false)
  supply.layers.set("base","version: 1\ndeny: [{shell: test}]\n")
  const revised=updatePlan(root,supply)
  assert.ok(revised.pending)
  revised.commit(false,new Set(revised.display().filter(r=>available(r)&&!r.declined)))
  assert.match(readSafe(root,file),/other/)
  assert.match(readSafe(root,file),/test/)
  assert.equal(updatePlan(root,supply).pending,false)
})

test("the four choices operate on the exact numbered set of selectable rows",()=>{
  const {rows} = ruleRows("opencode.jsonc","База",[],["one","two","three","blocked"].map(resource=>
    ({action:"shell",resource,effect:"ask"})))
  rows[3].blocked = "неизвестное происхождение"
  const indices = (decision,numbers) => [...selectPermissionChanges(decision,numbers,rows)].map(row=>rows.indexOf(row)+1)
  assert.deepEqual(indices("apply"),[1,2,3])
  assert.deepEqual(indices("apply_except","1, 3"),[2])
  assert.deepEqual(indices("reject"),[])
  assert.deepEqual(indices("reject_except","2–3"),[2,3])
  assert.throws(()=>indices("apply_except","4"),/недоступна/)
  assert.throws(()=>indices("reject_except",""),/номера/)
  assert.throws(()=>indices("apply","2"),/только в вариантах/)
  assert.match(formatRows(rows)[1],/добавлено поставкой/)
})

test("the project configuration and its manifest update and roll back as a unit",t=>{
  const {root,write,supply} = fixture(t)
  const definition = (path,limit) => ({
    path,description:"Test profile",example:`limit: ${limit}`,
    defaults:`limit: ${limit}\n`,schemaVersion:1,
    schema:{type:"object",properties:{limit:{type:"integer"}},required:["limit"],additionalProperties:false},
  })
  const main = "orchestration/config.yaml"
  const retired = "orchestration/retired.yaml"
  const added = "orchestration/parallelism.yaml"
  initializeProjectConfiguration(root,supply.version,[definition(main,10),definition(retired,3)])
  write(`.muagba/${main}`,"# keep this comment\nlimit: 20\n")
  write(`.muagba/${retired}`,"limit: 8\n")
  const manifest = readSafe(root,".muagba/manifest.json")
  const old = () => readSafe(root,`.muagba/defaults/${retired}`)

  const next = {...supply,configuration:{definitions:[definition(main,15),definition(added,4)]}}
  const planned = updatePlan(root,next)
  const rows = planned.display().filter(r=>r.label==="Конфигурация MUAGBA")
  assert.ok(rows.some(r=>r.path===`.muagba/defaults/${retired}` && r.after==="—"))
  assert.ok(rows.some(r=>r.path===`.muagba/${added}` && r.before==="—"))
  assert.throws(()=>planned.commit(false,new Set(rows.slice(0,1))),/манифест.*вместе/)
  assert.equal(old(),"limit: 3\n")

  planned.commit(false,new Set(rows))
  const saved = readProjectManifest(root)
  assert.equal(saved.schemaVersions[added],1)
  assert.equal(Object.hasOwn(saved.schemaVersions,retired),false)
  assert.equal(old(),null)
  assert.equal(readSafe(root,`.muagba/defaults/${main}`),"limit: 15\n")
  assert.equal(readSafe(root,`.muagba/${main}`),"# keep this comment\nlimit: 20\n")
  assert.equal(readSafe(root,`.muagba/${retired}`),"limit: 8\n")
  assert.equal(updatePlan(root,next).display().some(r=>r.label==="Конфигурация MUAGBA"),false)

  updatePlan(root,next,true).apply()
  assert.equal(old(),"limit: 3\n")
  assert.equal(readSafe(root,`.muagba/${added}`),null)
  assert.equal(readSafe(root,".muagba/manifest.json"),manifest)
})

test("the frame and permission plan share one rollback and preserve project text",async t=>{
  const {root,write,supply} = fixture(t)
  fs.mkdirSync(join(root,".opencode"))
  write("AGENTS.md","# Project\r\n\r\nPrivate project rule.\r\n")
  write(".opencode/check-frames.py","# project-specific version\n")

  const frame = await planFrame(root,pluginRoot)
  const file = ".opencode/guards"
  assert.ok(frame.conflicts.some(item=>item.path===".opencode/check-frames.py"))
  assert.ok(frame.changes.some(change=>change.path===file && change.targetMode===0o755))
  assert.equal(readSafe(root,file),null)
  const offer = updatePlan(root,{...supply,frame})
  const approved = new Set(offer.display().filter(r=>r.label==="Каркас MUAGBA"))
  offer.commit(false,approved)
  assert.equal(fs.statSync(join(root,file)).mode & 0o777,0o755)
  assert.match(readSafe(root,"AGENTS.md"),/^# Project\r\n\r\nPrivate project rule.\r\n/)
  assert.equal(readSafe(root,".opencode/check-frames.py"),"# project-specific version\n")
  assert.equal(readSafe(root,".muagba/defaults/permissions/base.yaml"),null)
  assert.deepEqual((await planFrame(root,pluginRoot)).changes,[])

  const rollback = updatePlan(root,{...supply,frame:await planFrame(root,pluginRoot)},true)
  fs.chmodSync(join(root,file),0o700)
  assert.throws(()=>rollback.apply(),/изменён/)
  fs.chmodSync(join(root,file),0o755)
  rollback.apply()
  assert.equal(readSafe(root,"AGENTS.md"),"# Project\r\n\r\nPrivate project rule.\r\n")
  assert.equal(readSafe(root,file),null)
  assert.equal(readSafe(root,".opencode/muagba-sync.json"),null)
})

test("compatible choices move into the common config without approving unrelated changes",t=>{
  const {root,write,supply} = fixture(t)
  fs.mkdirSync(join(root,".muagba/orchestration"))
  fs.mkdirSync(join(root,".opencode"))
  write(".muagba/orchestration/config.yaml","# Owner choice\nmanaged: false\n")
  write(".opencode/check.sh","#!/bin/bash\n# Project check\n")
  const configuration = projectConfigurationProposal(root,[])
  assert.deepEqual(configuration.mechanisms,{orchestration:"native",permissions:"layered"})
  assert.ok(configuration.missing.some(item=>item.path===".opencode/check.sh"))
  assert.equal(configuration.entryPoints,undefined)
  const plan = updatePlan(root,{...supply,configuration})
  assert.equal(plan.automaticRows.length,0)
  assert.equal(mechanisms(root),undefined)
  plan.commit(false,new Set(plan.display().filter(r=>r.label==="Конфигурация MUAGBA")))
  assert.deepEqual(mechanisms(root),configuration.mechanisms)
  assert.equal(readOrchestrationSettings(root).managed,false)
  assert.equal(readSafe(root,".muagba/orchestration/config.yaml"),"# Owner choice\nmanaged: false\n")
  assert.equal(readSafe(root,".opencode/check.sh"),"#!/bin/bash\n# Project check\n")
  assert.equal(readSafe(root,".muagba/defaults/permissions/base.yaml"),null)
  assert.equal(updatePlan(root,{...supply,configuration:projectConfigurationProposal(root,[])}).paused,false)
})

test("offer and approval keep the previous manifest in the same rollback",async t=>{
  const {root,write}=fixture(t)
  initializeProjectConfiguration(root,"0.8.1",[generalConfiguration,...orchestrationDefinitions()])
  write(".muagba/config.yaml",`mechanisms:
  orchestration: native
  permissions: legacy
  checks: legacy
updates:
  autoApplyCompatible: false
`)
  const path=".muagba/manifest.json"
  const original=readSafe(root,path)
  const approvals=[]
  const plans=[]
  let command
  const ctx={
    command:{transform:cb=>cb({add:entry=>{command=entry}})},
    session:{
      synthetic:async()=>{},
      get:async()=>({location:{directory:root}}),
      form:{
        create:async form=>{
          approvals.push(readSafe(root,path))
          plans.push(form.metadata.muagbaPermissionPlan)
          return {id:"form"}
        },
        get:async()=>({state:{status:"answered",answer:{decision:"apply"}}}),
      },
    },
  }
  const offer=await registerPermissionUpdate(ctx,{
    root,main:root,inventory:async()=>[],pluginRoot,log:()=>{},signal:new AbortController().signal,night:()=>false,
    configuration:()=>projectConfigurationProposal(root,[]),frame:()=>planFrame(root,pluginRoot),
  })
  await offer("session")
  const updated=readSafe(root,path)
  assert.equal(JSON.parse(updated).muagbaVersion,permissionSupply(pluginRoot,[]).version)
  await command.execute({sessionID:"session",prompt:{text:"rollback"}})
  assert.equal(readSafe(root,path),original)
  assert.deepEqual(approvals,[original,updated])
  assert.match(plans[0],/обновите плагин в связанных рабочих деревьях/)
})

test("unregistered managed mode with no eligible route cannot activate automatically",async t=>{
  const {root,write} = fixture(t)
  const source = "mechanisms:\n  orchestration: managed\nupdates:\n  autoApplyCompatible: false\n"
  write(".muagba/config.yaml",source)
  assert.equal(mechanisms(root),undefined)
  const messages = []
  const ctx = {
    command:{transform:cb=>cb({add:()=>{}})},
    session:{
      synthetic:async x=>messages.push(x.text),
      get:async()=>({location:{directory:root}}),
      form:{
        create:async()=>({id:"form"}),
        get:async()=>({state:{status:"answered",answer:{decision:"cancel"}}}),
      },
    },
  }
  const notify = await registerPermissionUpdate(ctx,{
    root,main:root,inventory:async()=>[],pluginRoot,log:()=>{},signal:new AbortController().signal,night:()=>false,
    configuration:()=>projectConfigurationProposal(root,[]),
  })
  await notify("session")
  assert.match(messages.join("\n"),/managed требует подтверждённой маршрутизации/)
  assert.equal(readSafe(root,".muagba/manifest.json"),null)
  assert.equal(readSafe(root,".muagba/config.yaml"),source)
  assert.equal(mechanisms(root),undefined)
})

test("pull restoring an old manifest: verify detached defaults, repair by consent and keep overrides",t=>{
  const {root,write,supply} = fixture(t)
  initializeProjectConfiguration(root,supply.version,[generalConfiguration])
  const manifest = ".muagba/manifest.json"
  const prior = readSafe(root,manifest)
  const git = (cwd,...args)=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.org",
    "-c","commit.gpgSign=false",...args],{cwd})
  const upstream = join(root,"../upstream")
  git(root,"init","-q")
  git(root,"commit","-qm","initial","--allow-empty")
  git(root,"clone","-q",root,upstream)
  fs.mkdirSync(join(upstream,".muagba"))
  fs.writeFileSync(join(upstream,manifest),prior)
  git(upstream,"add",manifest)
  git(upstream,"commit","-qm","old manifest")
  fs.unlinkSync(join(root,manifest))
  for (const d of orchestrationDefinitions()) {
    fs.mkdirSync(join(root,".muagba/defaults/orchestration"),{recursive:true})
    write(".muagba/defaults/"+d.path,d.defaults)
  }
  git(root,"pull","-q","--ff-only",upstream,"HEAD")
  fs.mkdirSync(join(root,".muagba/orchestration"),{recursive:true})
  const owner = "managed: false\nmaxPlanSteps: 23\n"
  write(".muagba/orchestration/config.yaml",owner)
  assert.equal(readOrchestrationSettings(root).maxPlanSteps,23)
  assert.throws(()=>checkOrchestration(root),/восстановите регистрацию/)
  const configuration = projectConfigurationProposal(root,[])
  const plan = updatePlan(root,{...supply,configuration})
  assert.match(plan.details().join("\n"),/Восстановить регистрацию .*routing.yaml/)
  assert.ok(!plan.automaticRows.some(r=>r.path===manifest))
  const routing = ".muagba/defaults/orchestration/routing.yaml"
  const original = readSafe(root,routing)
  write(routing,original+"# changed\n")
  assert.throws(()=>readOrchestrationSettings(root),/отличается от поставки/)
  assert.throws(()=>projectConfigurationProposal(root,[]),/отличается от поставки/)
  write(routing,original)
  plan.commit(false,new Set(plan.display().filter(r=>r.label==="Конфигурация MUAGBA")))
  checkOrchestration(root)
  assert.equal(readSafe(root,".muagba/orchestration/config.yaml"),owner)
  assert.equal(readProjectManifest(root).schemaVersions["orchestration/routing.yaml"],1)
  write(".muagba/config.yaml","mechanisms:\n  orchestration: managed\n")
  assert.throws(()=>checkOrchestration(root),/маршрутизация/)
  assert.ok(projectConfigurationProposal(root,[]).missing.some(x=>x.path.endsWith("routing.yaml")))
})

test("registered managed mode without a project profile is not activated by a blind install",t=>{
  const {root,write,supply} = fixture(t)
  initializeProjectConfiguration(root,supply.version,[generalConfiguration])
  write(".muagba/config.yaml","mechanisms:\n  orchestration: managed\n")
  assert.equal(readOrchestrationSettings(root),undefined)
  const configuration = projectConfigurationProposal(root,[])
  const plan = updatePlan(root,{...supply,configuration})
  assert.ok(plan.conflicts.some(reason=>reason.includes("маршрутизации")))
  assert.ok(!plan.display().some(row=>available(row)&&row.path.includes("orchestration/")))
})

test("review and form include concrete configuration effects without private command text",async t=>{
  const {root,supply} = fixture(t)
  const definitions = (limit,severity,secret)=>[
    {path:"orchestration/config.yaml",schemaVersion:1,schema:{type:"object"},
      defaults:`maxPlanSteps: ${limit}\n`,description:"Test",example:"{}"},
    ...checksConfigurationDefinitions().map(definition=>definition.path === "checks/checks.yaml" ? {
      ...definition,
      defaults:["unit","command"].map(name=>
        `${name}:\n  command: [${secret}]\n  timeout: 30\n  severity: ${severity}\n`).join(""),
    } : definition),
  ]
  initializeProjectConfiguration(root,supply.version,definitions(300,"warning","old-private-command"))
  let execute, form
  const messages = []
  const ctx = {
    command:{transform:cb=>cb({add:def=>{execute=text=>def.execute({sessionID:"session",prompt:{text}})}})},
    session:{
      synthetic:async x=>messages.push(x.text),
      get:async()=>({location:{directory:root}}),
      form:{
        create:async x=>{ form=x.metadata.muagbaPermissionPlan; return {id:"form"} },
        get:async()=>({state:{status:"answered",answer:{decision:"cancel"}}}),
      },
    },
  }
  await registerPermissionUpdate(ctx,{
    root,main:root,inventory:async()=>[],pluginRoot,log:()=>{},signal:new AbortController().signal,night:()=>false,
    configuration:()=>({definitions:definitions(301,"blocking","new-private-command")}),
  })
  await execute("diff")
  const difference = messages.at(-1)
  await execute("")
  for (const output of [difference,form]) {
    assert.match(output,/maxPlanSteps: 300 → 301/)
    assert.match(output,/unit\.severity: warning → blocking/)
    assert.match(output,/command\.severity: warning → blocking/)
    assert.match(output,/unit\.command: изменилось; содержимое скрыто/)
    assert.match(output,/command\.command: изменилось; содержимое скрыто/)
    assert.doesNotMatch(output,/private-command|private-secret/)
  }
})

test("first registration shows a blocking check even when its shipped file is already present",t=>{
  const {root,write,supply} = fixture(t)
  const definitions = checksConfigurationDefinitions().map(definition=>definition.path === "checks/checks.yaml" ? {
    ...definition,
    defaults:"unit:\n  command: [fixture-private-command]\n  timeout: 30\n  severity: blocking\n",
  } : definition)
  fs.mkdirSync(join(root,".muagba/defaults/checks"),{recursive:true})
  for (const definition of definitions) write(`.muagba/defaults/${definition.path}`,definition.defaults)
  const plan = updatePlan(root,{...supply,configuration:{definitions}})
  assert.equal(plan.compatible,false)
  const details = plan.details().join("\n")
  assert.match(details,/unit\.severity: — → blocking/)
  assert.match(details,/unit\.command: изменилось; содержимое скрыто/)
  assert.doesNotMatch(details,/fixture-private-command/)
})

test("removing a managed permission layer checks its mode and rollback restores it",t=>{
  const {root,supply} = fixture(t)
  const file = ".muagba/defaults/permissions/roles/retired-role.yaml"
  const text = "version: 1\nask: [{edit: fixture.txt}]\n"
  supply.layers.set("roles/retired-role",text)
  updatePlan(root,supply).apply()
  fs.chmodSync(join(root,file),0o640)
  supply.layers.delete("roles/retired-role")
  assert.equal(updatePlan(root,supply).pending,false)
  supply.remove=[{edit:"fixture.txt"}]
  const before = updatePlan(root,supply)
  fs.chmodSync(join(root,file),0o660)
  assert.notEqual(updatePlan(root,supply).id,before.id)
  assert.throws(()=>before.apply(),/изменён/)
  assert.equal(readSafe(root,file),text)
  fs.chmodSync(join(root,file),0o640)
  updatePlan(root,supply).apply()
  assert.equal(readSafe(root,file),null)
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,file),text)
  assert.equal(fs.statSync(join(root,file)).mode & 0o777,0o640)
})

test("accepting one new MCP restriction retains comments between unchanged tools",t=>{
  const {root,write}=fixture(t)
  const identity="sha256:"+"a".repeat(64)
  const supply=permissionSupply(pluginRoot,[{kind:"mcp",name:"abc",identity,canAllow:true,fallback:"ask"}])
  const path=".muagba/defaults/permissions/mcp/abc.yaml"
  const base=`version: 1\nask:\n  - tool: abc_a\n  - tool: abc_b\n`
  supply.layers.set("mcp/abc",base)
  updatePlan(root,supply).apply()
  write(path,base.replace("  - tool: abc_b","  # keep\n  - tool: abc_b"))
  supply.layers.set("mcp/abc",base+"deny: [{tool: abc_c}]\n")
  const p=updatePlan(root,supply)
  p.commit(false,new Set(p.display().filter(available)))
  assert.match(readSafe(root,path),/abc_a\n  # keep\n  - tool: abc_b/)
  assert.equal(updatePlan(root,supply).pending,false)
})

test("replacing a general rule preserves the priority of a rejected deletion",()=>{
  const ask={action:"shell",resource:"demo *",effect:"ask"}
  const deny={action:"shell",resource:"demo protected",effect:"deny"}
  const allow={...ask,effect:"allow"}
  const part=ruleRows("opencode.jsonc","База",[ask,deny],[allow])
  assert.deepEqual(part.merge(r=>r===part.rows[0]).map(x=>x.rule),[allow,deny])
})

test("accepting the only change preserves manual YAML comments across repeat",t=>{
  const {root,supply,write}=fixture(t)
  const path=".muagba/defaults/permissions/base.yaml"
  const base="version: 1\nallow:\n  - edit: mine\n  - read: shared\n"
  supply.layers.set("base",base)
  updatePlan(root,supply).apply(true)
  write(path,base.replace("  - read","  # keep\n  - read"))
  supply.layers.set("base",base+"deny: [{edit: new}]\n")
  const p=updatePlan(root,supply)
  p.commit(true,new Set(p.display().filter(available)))
  assert.match(readSafe(root,path),/# keep/)
  assert.equal(updatePlan(root,supply).pending,false)
})

test("partial JSONC approval never imports an unapproved relaxation into mandatory rules",t=>{
  const {root,supply,write}=fixture(t)
  updatePlan(root,supply).apply()
  const tag='"resource": "git push --no-verify*", "effect": "deny"'
  write("opencode.jsonc",supply.template.replace(tag,tag.replace("deny","allow")))
  supply.template=supply.template.replace('"pwd *"', '"pwd2"')
  const p=updatePlan(root,supply)
  p.commit(false,new Set(p.display().filter(r=>r.label.endsWith(" pwd2"))))
  const guard=()=>activeTemplate(root,supply.template).find(r=>r.resource==="git push --no-verify*").effect
  assert.equal(guard(),"deny")
  assert.match(readSafe(root,"opencode.jsonc"),/git push --no-verify\*", "effect": "allow"/)
  const replay=updatePlan(root,supply)
  const fix=replay.display().find(r=>r.label.endsWith(" git push --no-verify*"))
  assert.ok(fix.conflict)
  assert.equal(fix.previous,"Отклонено")
  replay.commit(false,new Set([fix]))
  assert.equal(guard(),"deny")
  assert.doesNotMatch(readSafe(root,"opencode.jsonc"),/git push --no-verify\*", "effect": "allow"/)
})

test("MCP fallback and first or last group cannot be accepted independently",t=>{
  const {root}=fixture(t)
  const identity="sha256:"+"a".repeat(64)
  const supply=permissionSupply(pluginRoot,[{kind:"mcp",name:"abc",identity,canAllow:true,fallback:"allow"}])
  updatePlan(root,supply).apply()
  const pin=supply.layers.get("mcp/abc")
  supply.layers.set("mcp/abc",pin+"deny: [{tool: abc}]\n")
  for (const fallback of ["allow","ask"]) {
    supply.fallbacks.set("mcp/abc",fallback)
    if (fallback==="ask") {
      supply.layers.set("mcp/abc",pin)
      supply.remove=[{tool:"abc"}]
    }
    const p=updatePlan(root,supply)
    const rows=p.display().filter(available)
    assert.equal(rows.length,2)
    const before=readSafe(root,"@state")
    for (const item of rows) assert.throws(()=>p.commit(false,new Set([item])),/MCP/)
    assert.equal(readSafe(root,"@state"),before)
    p.apply()
  }
})

test("partial owner selection preserves rejected rules, records history and rolls back only writes",t=>{
  const {root,supply,write}=fixture(t)
  updatePlan(root,supply).apply()
  const path=".muagba/defaults/permissions/base.yaml"
  const manual="version: 1\nallow:\n  - edit: mine # keep\n  # keep too\n  - edit: second\n  - read: shared\n"
  write(path,manual)
  supply.layers.set("base","version: 1\ndeny: [{read: shared}, {edit: new}]\n")
  supply.template=supply.template.replace('"pwd *"', '"pwd -P"').replace('"ls *"', '"ls new"')
  const p=updatePlan(root,supply)
  const rows=p.display(true)
  const num=label=>rows.findIndex(r=>r.label.trim()===label)+1
  assert.ok(rows[num("read shared")-1].conflict)
  assert.match(formatRows(rows).join("\n"),/Предыдущее решение/)
  const unavailable=rows.findIndex(r=>!available(r))+1
  assert.ok(unavailable)
  for (const bad of ["","0","2-1","1.2","999999999999","2,",String(unavailable)]) assert.throws(()=>selectNumbers(bad,rows))
  const a=num("read shared"), b=num("edit new")
  const choice=selectNumbers(`${a}, ${a}-${b}, ${num("База shell pwd -P")}`,rows)
  assert.equal(choice.size,3)
  const result=p.commit(true,choice)
  assert.equal(result.count,2)
  assert.equal(result.report.length,3)
  assert.match(readSafe(root,path),/edit: mine # keep/)
  assert.match(readSafe(root,path),/# keep too/)
  const installed=activeTemplate(root,supply.template)
  for (const name of ["pwd *","pwd -P","ls *"]) assert.ok(installed.some(r=>r.resource===name),name)
  assert.ok(!installed.some(r=>r.resource==="ls new"))
  const replay=updatePlan(root,supply)
  assert.equal(replay.auto,false)
  assert.equal(replay.display(true).at(-1).previous,"Отклонено")
  assert.equal(replay.display().find(r=>r.label.trim()==="edit mine").previous,undefined)
  assert.equal(replay.display().find(r=>r.label.endsWith(" ls new")).previous,"Отклонено")
  assert.equal(replay.display().find(r=>r.label.trim()==="read shared").previous,"Принято")
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,path),manual)
})

test("first update compares generated defaults with local overrides and a missing wildcard",t=>{
  const {root,supply,write}=fixture(t)
  // An older delivery proposing blanket allow must still warn the owner.
  supply.template=supply.template.replace('"resource": "*", "effect": "ask"','"resource": "*", "effect": "allow"')
  const project='{"permissions":[{"action":"shell","resource":"pwd *","effect":"ask"}], "agents":{}}'
  const base=readPermissionRules(supply.template)
  const old=renderPermissions(project,base.slice(1),[])
  write("opencode.jsonc",old)
  const p=updatePlan(root,supply)
  const rows=p.display().filter(r=>r.path==="opencode.jsonc")
  assert.deepEqual(rows.filter(available).map(r=>[r.label,r.before,r.after]),[["База * *","—","allow"],["Проект shell pwd *","ask","allow"]])
  assert.match(rows.find(r=>r.label==="Проект shell pwd *").conflict,/пользовательского/)
  assert.match(p.conflicts.join(" "),/\* \* → allow/)
  assert.equal(p.compatible,false)
  p.commit(false,new Set(p.display().filter(r=>available(r)&&r.path!=="opencode.jsonc")))
  assert.equal(readSafe(root,"opencode.jsonc"),old)
  const retry=updatePlan(root,supply)
  const grant=retry.display().find(r=>r.label==="База * *")
  assert.equal(grant.previous,"Отклонено")
  retry.commit(false,new Set([grant]))
  assert.deepEqual(readPermissionRules(readSafe(root,"opencode.jsonc")),readPermissionRules(renderPermissions(project,base,[])))
  assert.equal(updatePlan(root,supply).pending,false)
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,"opencode.jsonc"),old)
  for (const edited of [old.replace('"ls *"','"extra"'),old.replace('"deny"','"allow"')]) {
    write("opencode.jsonc",edited)
    assert.ok(updatePlan(root,supply).display().some(r=>r.conflict))
    assert.equal(readSafe(root,"opencode.jsonc"),edited)
  }
})

test("missing top-level array: preserve agent rules, require boundaries, restore exact bytes",t=>{
  const {root,supply,write}=fixture(t)
  const old='{"agents":{"x":{"permissions":[]}}, // keep\r\n}'
  write("opencode.jsonc",old)
  const p=updatePlan(root,supply)
  const rows=p.display().filter(r=>r.path==="opencode.jsonc")
  assert.ok(rows.length>100 && rows.every(r=>available(r)&&r.before==="—"))
  assert.throws(()=>p.commit(false,new Set([rows[0]])),/Границы/)
  assert.equal(readSafe(root,"@state"),null)
  p.commit(false,new Set())
  assert.equal(readSafe(root,"opencode.jsonc"),old)
  const retry=updatePlan(root,supply)
  retry.commit(false,new Set(retry.display().filter(r=>r.label.startsWith("Границы "))))
  const text=readSafe(root,"opencode.jsonc")
  assert.ok(text.startsWith(old.slice(0,-1)))
  assert.ok(readPermissionRules(text).some(r=>r.effect==="deny"))
  assert.ok(!readPermissionRules(text).some(r=>r.action==="*"))
  assert.equal(updatePlan(root,supply).conflicts.length,0)
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,"opencode.jsonc"),old)
})

test("blocked sources leave independent rows and enable available; rejecting changes writes history only",t=>{
  const {root,supply,write}=fixture(t)
  write("opencode.jsonc",supply.template.replace('"pwd *"','"private-secret"').replace('"permissions": [','"permissions": [ // muagba:broken\n'))
  const p=updatePlan(root,supply)
  const rows=p.display(true)
  assert.ok(rows.some(r=>r.blocked))
  assert.throws(()=>selectNumbers("1",rows))
  p.commit(true,new Set())
  assert.equal(readSafe(root,".muagba/defaults/permissions/base.yaml"),null)
  const replay=updatePlan(root,supply)
  assert.equal(replay.auto,false)
  const all=replay.display(true).filter(available)
  assert.ok(all.every(r=>r.previous==="Отклонено"))
  replay.commit(true,new Set(all))
  assert.equal(updatePlan(root,supply).auto,true)
  assert.match(readSafe(root,"opencode.jsonc"),/private-secret/)
  assert.ok(readSafe(root,".muagba/defaults/permissions/base.yaml"))
})
function fixture(t) {
  const tmp = fs.mkdtempSync(join(tmpdir(),"update-"))
  const root = join(tmp,"project")
  const old = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = join(tmp,"state")
  t.after(()=>{
    if (old) process.env.XDG_STATE_HOME = old
    else delete process.env.XDG_STATE_HOME
    fs.rmSync(tmp,{recursive:true,force:true})
  })
  const write = (file,text)=>fs.writeFileSync(join(root,file),text)
  fs.mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  fs.mkdirSync(join(root,".muagba/local"))
  write(".muagba/permissions/base.yaml","version: 1\ndeny: [{edit: protected}, {edit: other}]\n")
  write(".muagba/local/permissions.yaml","version: 1\nallow: [{edit: protected}]\n# private-secret\n")
  const supply = permissionSupply(pluginRoot,[])
  write("opencode.jsonc",supply.template)
  return {root,write,supply}
}

test("trust changes managed defaults only, can be revoked and never comes from role files",t=>{
  const {root,write,supply}=fixture(t)
  const file="opencode.jsonc"
  const base=".muagba/permissions/base.yaml"
  const original=readSafe(root,base)
  const rules=()=>readPermissionRules(readSafe(root,file))
  updatePlan(root,supply).apply()
  const before=rules()
  write(base,original+"unmatched: allow\n")
  const plan=updatePlan(root,supply)
  assert.deepEqual(plan.conflicts,[])
  assert.equal(plan.compatible,false)
  assert.equal(plan.pending,true)
  plan.commit(false,new Set(plan.display().filter(available)))
  const external=/^(cat|find) (\/\*|\* \/\*|\*\.\.\*|\*~\*)$/
  const expected=before.map(r=>((["*","external_directory"].includes(r.action) &&
    r.resource==="*") || (r.action==="shell" && external.test(r.resource))) ? {...r,effect:"allow"} : r)
  for (const [guard,last] of [["cat *$*","cat *~*"],["find -*","find *~*"]]) {
    const start=expected.findIndex(r=>r.resource===guard)
    const end=expected.findIndex(r=>r.resource===last)
    expected.splice(start,end-start+1,...expected.slice(start,end+1).sort((a,b)=>a.effect.localeCompare(b.effect)))
  }
  assert.deepEqual(rules(),expected)
  assert.deepEqual(activeTemplate(root,supply.template),expected)
  for (const command of ["find -L /tmp","find -L ../src","find -L ~/src","find $dir ~/src","cat $file ~/notes",
    "cat /tmp/.env","find /tmp -delete","find /tmp -exec echo {} ;"])
    assert.equal(shellRule(command,rules()).effect,"ask",command)
  for (const command of ["find /tmp","find ../src","find ~/src","cat /tmp/notes","cat ~/notes"])
    assert.equal(shellRule(command,rules()).effect,"allow",command)
  assert.equal(updatePlan(root,supply).pending,false)
  write(base,original)
  updatePlan(root,supply).apply()
  assert.deepEqual(rules(),before)
  write(".muagba/local/permissions.yaml","version: 1\nunmatched: allow\n")
  assert.throws(()=>loadLayers(root,"day"),/unmatched/)
})

test("overlapping project overrides keep argument guards after trusted path grants",t=>{
  const {root,write,supply}=fixture(t)
  const file="opencode.jsonc"
  write(file,renderPermissions("{}",readPermissionRules(supply.template),[]))
  updatePlan(root,supply).apply()
  const original=readSafe(root,file).replace(generated.end,
    generated.end+'\n    {"action":"external_directory","resource":"*","effect":"deny"},')
  assert.notEqual(original,readSafe(root,file))
  write(file,original)
  write(".muagba/permissions/base.yaml","version: 1\nunmatched: allow\n")
  const plan=updatePlan(root,supply)
  const changes=plan.display().filter(r=>available(r)&&r.label.startsWith("База "))
  assert.throws(()=>plan.commit(false,new Set(changes.filter(r=>!r.label.endsWith("find -*")))),/перестановке/)
  assert.equal(readSafe(root,file),original)
  plan.commit(false,new Set(changes))
  const rules=readPermissionRules(readSafe(root,file))
  assert.equal(rules.findLast(r=>r.action==="external_directory").effect,"deny")
  assert.equal(shellRule("find -L /tmp",rules).effect,"ask")
  assert.equal(shellRule("cat $file ~/notes",rules).effect,"ask")
  assert.equal(shellRule("find /tmp",rules).effect,"allow")
  assert.equal(updatePlan(root,supply).pending,false)
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,file),original)
})

test("trusted installation preserves explicit native wildcard and directory decisions",t=>{
  const {root,write,supply}=fixture(t)
  const own=[{action:"*",resource:"*",effect:"ask"},{action:"external_directory",resource:"*",effect:"deny"}]
  write("opencode.jsonc",JSON.stringify({permissions:own}))
  write(".muagba/permissions/base.yaml","version: 1\nunmatched: allow\n")
  const plan=updatePlan(root,supply)
  plan.commit(false,new Set(plan.display().filter(available)))
  const actual=readPermissionRules(readSafe(root,"opencode.jsonc"))
  assert.deepEqual(actual.filter(r=>own.some(o=>o.action===r.action && o.resource===r.resource)),own)
  assert.equal(updatePlan(root,supply).pending,false)
})

test("guards off: repeated checks preserve the disabled file and still detect edits",t=>{
  const {root,write,supply}=fixture(t)
  execFileSync("git",["init","-q"],{cwd:root})
  const toggle=mode=>execFileSync("python3",["-B",join(pluginRoot,"scripts/guards_switch.py"),mode],
    {cwd:root,env:{...process.env,MUAGBA_NO_LOG:"1"}})
  updatePlan(root,supply).apply()
  const original=readSafe(root,"opencode.jsonc")
  const state=readSafe(root,"@state")
  toggle("off")
  const disabled=readSafe(root,"opencode.jsonc")
  assert.match(disabled,/^\/\/ MUAGBA-OFF /m)
  for (let n=0;n<6;n++) {
    const plan=updatePlan(root,supply)
    assert.deepEqual(plan.conflicts,[])
    assert.equal(plan.pending,false)
    assert.equal(plan.count,0)
  }
  assert.equal(readSafe(root,"@state"),state)
  assert.equal(readSafe(root,"opencode.jsonc"),disabled)
  const newer={...supply,template:supply.template.replace('"allow"','"ask"')}
  assert.ok(updatePlan(root,newer).conflicts.some(c=>c.includes("отложено")))
  write("opencode.jsonc",disabled.replace("// MUAGBA-OFF ",""))
  assert.ok(updatePlan(root,supply).conflicts.some(c=>c.startsWith("opencode.jsonc:")))
  write("opencode.jsonc",original)
  assert.ok(updatePlan(root,supply).conflicts.some(c=>c.startsWith("opencode.jsonc:")))
  write("opencode.jsonc",disabled.replace('"action"', '"changed"'))
  assert.ok(updatePlan(root,supply).conflicts.some(c=>c.startsWith("opencode.jsonc:")))
  write("opencode.jsonc",disabled)
  toggle("on")
  assert.equal(readSafe(root,"opencode.jsonc"),original)
  assert.equal(updatePlan(root,supply).pending,false)
})

test("disabled update preserves local and inherited rules and previously declined changes",t=>{
  const {root,write,supply}=fixture(t)
  const configHome=process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME=join(root,"isolated")
  t.after(()=>{
    if (configHome===undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME=configHome
  })
  execFileSync("git",["init","-q"],{cwd:root})
  const personal=["allow","ask","deny"].map((effect,i)=>({action:"shell",resource:`custom-${i}`,effect}))
  write("opencode.jsonc",renderPermissions(JSON.stringify({permissions:personal}),readPermissionRules(supply.template),[]))
  updatePlan(root,supply).apply()
  const newer={...supply,template:supply.template.replace('"allow"','"ask"')}
  const proposal=updatePlan(root,newer)
  assert.ok(proposal.pending)
  proposal.commit(false,new Set())
  assert.equal(updatePlan(root,newer).pending,false)
  execFileSync("python3",["-B",join(pluginRoot,"scripts/guards_switch.py"),"off"],
    {cwd:root,env:{...process.env,MUAGBA_NO_LOG:"1"}})
  const disabled=readSafe(root,"opencode.jsonc")
  assert.deepEqual(readPermissionRules(disabled),personal)
  const inherited=Array.from({length:73},(_,i)=>({action:"fixture",resource:`rule-${i}`,effect:"ask"}))
  for (const parent of [false,true]) {
    if (parent) {
      write("../opencode.jsonc",renderPermissions('{"permissions":[]}',inherited,[]))
      execFileSync("python3",["-B",join(pluginRoot,"scripts/guards_switch.py"),"off"],
        {cwd:root,env:{...process.env,MUAGBA_NO_LOG:"1"}})
    }
    const data=readSafe(root,"opencode.jsonc")
    if (parent) assert.equal(data.match(/MUAGBA-INHERITED/g)?.length,73)
    const p=updatePlan(root,newer)
    assert.deepEqual(p.conflicts,[])
    assert.equal(p.pending,false)
    assert.equal(readSafe(root,"opencode.jsonc"),data)
    if (parent) {
      const tampered=data.replace('"effect": "allow"','"effect": "ask"')
      assert.notEqual(tampered,data)
      write("opencode.jsonc",tampered)
      assert.ok(updatePlan(root,newer).conflicts.some(c=>c.startsWith("opencode.jsonc:")))
    }
  }
})

test("an inherited-only disabled checkout cannot acquire active MUAGBA rules",t=>{
  const {root,write,supply}=fixture(t)
  execFileSync("git",["init","-q"],{cwd:root})
  write("../opencode.jsonc",renderPermissions('{"permissions":[]}',[{action:"fixture",resource:"*",effect:"ask"}],[]))
  write("opencode.jsonc",'{"permissions":[]}')
  execFileSync("python3",["-B",join(pluginRoot,"scripts/guards_switch.py"),"off"],
    {cwd:root,env:{...process.env,MUAGBA_NO_LOG:"1"}})
  const before=readSafe(root,"opencode.jsonc")
  assert.match(before,/MUAGBA-INHERITED/)
  assert.doesNotMatch(before,/MUAGBA-OFF/)
  const p=updatePlan(root,supply)
  assert.ok(!p.display().some(r=>r.path==="opencode.jsonc" && available(r)))
  p.commit(false,new Set(p.display().filter(available)))
  assert.equal(readSafe(root,"opencode.jsonc"),before)
})

test("declined initial permissions stay silent across disabled sessions with inherited rules",async t=>{
  const {root,write,supply}=fixture(t)
  execFileSync("git",["init","-q"],{cwd:root})
  write("../opencode.jsonc",renderPermissions('{"permissions":[]}',[{action:"fixture",resource:"*",effect:"ask"}],[]))
  write("opencode.jsonc",'{"permissions":[]}')
  const first=updatePlan(root,supply)
  assert.ok(first.display().some(r=>r.path==="opencode.jsonc" && available(r)))
  first.commit(false,new Set(first.display().filter(r=>r.path!=="opencode.jsonc" && available(r))))
  assert.equal(updatePlan(root,supply).pending,false)
  const toggle=mode=>execFileSync("python3",["-B",join(pluginRoot,"scripts/guards_switch.py"),mode],
    {cwd:root,env:{...process.env,MUAGBA_NO_LOG:"1"}})
  toggle("off")
  const before=readSafe(root,"opencode.jsonc")
  assert.match(before,/MUAGBA-INHERITED/)
  assert.doesNotMatch(before,/MUAGBA-OFF/)
  const messages=[]
  for (const id of ["first","second"]) {
    const ctx={command:{transform:cb=>cb({add:()=>{}})},session:{
      synthetic:async x=>messages.push(x.text),get:async()=>({location:{directory:root}})}}
    const notify=await registerPermissionUpdate(ctx,{root,main:root,inventory:async()=>[],pluginRoot,
      signal:new AbortController().signal,night:()=>false,log:()=>{}})
    await notify(id)
    assert.deepEqual(messages,[])
    assert.equal(updatePlan(root,supply).pending,false)
    assert.equal(readSafe(root,"opencode.jsonc"),before)
  }
  toggle("on")
  assert.equal(updatePlan(root,supply).pending,false)
})

test("installed boundaries, both modes, role, personal override, rollback and pause",t=>{
  const {root,supply,write} = fixture(t)
  const next = structuredClone(supply)
  next.template = next.template.replace('"resource": "pwd *", "effect": "allow"','"resource": "pwd *", "effect": "deny"')
  const pwd = ()=>activeTemplate(root,next.template).find(r=>r.resource==="pwd *").effect
  next.layers.set("roles/reviewer","version: 1\ndeny: [{edit: code}]")
  next.layers.set("night","version: 1\ndeny: [{edit: night}]")
  assert.equal(pwd(),"allow")
  const plan = updatePlan(root,next)
  assert.equal(plan.compatible,false)
  assert.equal(readSafe(root,"@state"),null)
  plan.apply(true)
  assert.equal(pwd(),"deny")
  for (const mode of ["day","night"]) {
    const policy = loadLayers(root,mode)
    const decision = policy.decide("edit","protected","reviewer")
    assert.equal(decision.effect,"allow")
    assert.equal(decision.source,".muagba/local/permissions.yaml")
    assert.equal(policy.decide("edit","other","reviewer").effect,"deny")
    assert.equal(policy.decide("edit","code","reviewer").effect,"deny")
    assert.equal(policy.decide("edit","night","build").effect,mode==="night"?"deny":"allow")
  }
  assert.equal(updatePlan(root,next).pending,false)
  updatePlan(root,next,true).apply()
  assert.equal(pwd(),"allow")
  assert.equal(updatePlan(root,next).paused,true)
  assert.match(fs.readFileSync(join(root,".muagba/local/permissions.yaml"),"utf8"),/private-secret/)
  updatePlan(root,next).apply()
  write("opencode.jsonc",next.template+"\n// manual")
  assert.throws(()=>updatePlan(root,next,true).apply(),/Конфликт/)
})

test("MCP reconnect changes runtime access without reinstalling accepted profiles",t=>{
  const {root}=fixture(t)
  const names=["narta","narta-agent"]
  const state=status=>connectionPermissions(root,[],names.map(name=>({name,status:{status}})),
    new Map(names.map(name=>[name,{type:"remote",url:"https://example.test/mcp"}])))
  const supply=status=>permissionSupply(pluginRoot,state(status).connections)
  updatePlan(root,supply("connected")).apply(true)
  for (const [status,effect] of [["failed","ask"],["disabled","deny"],["connected","allow"]]) {
    const plan=updatePlan(root,supply(status))
    assert.equal(plan.pending,false,`${status}: ${plan.diff.join("\n")}`)
    assert.equal(plan.count,0)
    for (const name of names) assert.equal(state(status).decision(`${name}_get_task`,["*"]).effect,effect)
  }
  const changed=supply("failed")
  changed.layers.set("mcp/narta","version: 1\ndeny: [{tool: narta_get_task}]\n")
  const plan=updatePlan(root,changed)
  assert.ok(plan.pending && plan.diff.some(line=>line.includes("mcp/narta.yaml")))
})

test("empty plugin defaults stay readable by 0.8.1 without binding an identity",t=>{
  const {root}=fixture(t)
  const plugins=[{id:"fixture",source:{type:"builtin"},state:{status:"active"}}]
  const inventory=()=>connectionPermissions(root,plugins,[],new Map())
  const supply=permissionSupply(pluginRoot,inventory().connections)
  const old=structuredClone(supply)
  const path=".muagba/defaults/permissions/plugins/fixture.yaml"
  const prior="version: 1\nrules: []\n"
  old.layers.set("plugins/fixture",prior)
  updatePlan(root,old).apply()
  assert.equal(readSafe(root,path),prior)
  const plan=updatePlan(root,supply)
  assert.deepEqual(plan.conflicts,[])
  plan.apply()
  // In 0.8.1 even an empty rules key requires an identity. A bare
  // version declares no rules or grants in either schema.
  assert.equal(readSafe(root,path),"version: 1\n")
  assert.equal(inventory().decision("fixture_run",["*"]),undefined)
  assert.equal(updatePlan(root,supply).pending,false)
  updatePlan(root,supply,true).apply()
  assert.equal(readSafe(root,path),prior)
})

test("MCP endpoint changes do not prevent rollback; plugin profile grants nothing",t=>{
  const {root} = fixture(t)
  const inventory = url=>connectionPermissions(root,
    [{id:"fixture",source:{type:"package",target:"package",version:"1"},state:{status:"active"}}],
    [{name:"db",status:{status:"connected"}}],new Map([["db",{type:"remote",url}]]))
  // Reproduce the 0.7.2 supply, including its explicit empty rule list.
  const supply = url=>{
    const old=permissionSupply(pluginRoot,inventory(url).connections)
    old.layers.set("mcp/db","version: 1\nrules: []\n")
    return old
  }
  const effect = url=>inventory(url).decision("db_list",["*"]).effect
  assert.equal(effect("old"),"allow")
  const p = updatePlan(root,supply("old"))
  p.apply(true)
  assert.equal(effect("new"),"allow")
  assert.equal(inventory("new").decision("fixture_run",["*"]),undefined)
  assert.ok(readSafe(root,".muagba/defaults/permissions/plugins/fixture.yaml"))
  assert.equal(updatePlan(root,supply("new")).pending,false)
  updatePlan(root,supply("new"),true).apply()
  assert.equal(effect("new"),"allow")
})

test("installing a default profile preserves the project MCP fallback in the report and runtime",t=>{
  const {root,write} = fixture(t)
  const state = ()=>connectionPermissions(root,[],[{name:"docs",status:{status:"connected"}}],
    new Map([["docs",{type:"remote",url:"https://docs.example/mcp"}]]))
  fs.mkdirSync(join(root,".muagba/permissions/mcp"))
  write(".muagba/permissions/mcp/docs.yaml",`version: 1\nask: [{tool: docs_write}]\n`)
  const read = ()=>state().decision("docs_read",["*"]).effect
  assert.equal(read(),"ask")
  const plan = updatePlan(root,permissionSupply(pluginRoot,state().connections))
  assert.ok(plan.diff.some(line=>line.includes("mcp/docs.yaml") && line.includes("ask → ask")))
  plan.apply(true)
  assert.equal(read(),"ask")
})

test("old empty installed profiles do not force confirmation",t=>{
  const {root} = fixture(t)
  const names = ["narta-agent","narta"]
  const inventory = (url="original",status="connected")=>connectionPermissions(root,[],
    names.map(name=>({name,status:{status}})),new Map(names.map(name=>[name,{type:"remote",url}])))
  const decide = (name,...args)=>inventory(...args).decision(`${name}_get_task`,["*"]).effect
  const old = permissionSupply(pluginRoot,inventory().connections)
  for (const name of names) old.layers.set(`mcp/${name}`,"version: 1\nrules: []\n")
  old.version = "0.7.2"
  updatePlan(root,old).apply(true)
  const supply = ()=>permissionSupply(pluginRoot,inventory().connections)
  const plan = updatePlan(root,supply())
  assert.ok(plan.diff.some(line=>line.includes("narta-agent.yaml") && line.includes("allow → allow")))
  assert.equal(decide("narta-agent"),"allow")
  plan.apply(true)
  assert.equal(decide("narta-agent"),"allow")
  assert.equal(decide("narta"),"allow")
  assert.equal(decide("narta-agent","replacement"),"allow")
  assert.equal(decide("narta-agent","original","failed"),"ask")
  assert.equal(decide("narta-agent","original","disabled"),"deny")
  assert.equal(updatePlan(root,supply()).pending,false)
  updatePlan(root,supply(),true).apply()
  assert.equal(decide("narta-agent"),"allow")
})

test("manual conflict preserves previously accepted mandatory guard",t=>{
  const {root,write,supply} = fixture(t)
  updatePlan(root,supply).apply(true)
  write("opencode.jsonc",supply.template.replace('"resource": "ls *"','"resource": "ls local"'))
  supply.template = supply.template.replace('"resource": "pwd *", "effect": "allow"','"resource": "pwd *", "effect": "deny"')
  const p = updatePlan(root,supply)
  assert.ok(p.conflicts.length)
  assert.throws(()=>p.apply(),/Конфликт/)
  assert.equal(activeTemplate(root,supply.template).find(r=>r.resource==="pwd *").effect,"allow")
})

test("read-only inspection, owner refusal, stale form, child and sibling, no secret in journal",async t=>{
  const {root,write} = fixture(t)
  const events = [], messages = []
  let execute, reply = "cancel", forms = 0, parentID
  const ctx = {
    command:{transform:cb=>cb({add:def=>{execute = text=>def.execute({sessionID:"session",prompt:{text}})}})},
    session:{
      synthetic:async x=>messages.push(x.text),
      get:async()=>({location:{directory:root},parentID}),
      form:{
        create:async()=>({id:String(++forms)}),
        get:async()=>{
          if (reply==="stale") write(".muagba/local/permissions.yaml","version: 1\n# changed\n")
          return {state:{status:"answered",answer:{decision:reply==="cancel"?"cancel":"apply"}}}
        },
      },
    },
  }
  const opts = {root,main:root,inventory:async()=>[],pluginRoot,log:(_,data)=>events.push(data),
    signal:new AbortController().signal,night:()=>false}
  const notify = await registerPermissionUpdate(ctx,opts)
  await execute("check")
  await execute("diff")
  assert.equal(forms,0)
  parentID = "parent"
  await notify("session")
  assert.equal(forms,0)
  parentID = undefined
  await execute("offer")
  await notify("session")
  assert.equal(forms,1,"offer in an existing chat is shown once for the exact plan")
  assert.equal(events.at(-1).result,"cancelled")
  assert.match(messages.at(-2),/Предыдущее решение/)
  await execute("")
  assert.equal(events.at(-1).result,"cancelled")
  reply = "stale"
  await execute("")
  assert.equal(events.at(-1).result,"stale")
  parentID = "parent"
  await execute("")
  assert.equal(events.at(-1).result,"deferred")
  assert.equal(forms,3)
  assert.equal(readSafe(root,"@state"),null)
  parentID=undefined
  reply="apply"
  write("opencode.jsonc",'{"permissions":[],"permissions":[]}')
  await execute("")
  assert.match(messages.at(-1),/применено частично[\s\S]*Не применено:[\s\S]*БЛОК.*opencode.jsonc/)
  assert.equal(readSafe(root,"opencode.jsonc"),'{"permissions":[],"permissions":[]}')
  let siblingInventoryCalls = 0
  const siblingNotify = await registerPermissionUpdate(ctx,{...opts,root:join(root,"sibling"),
    inventory:async()=>{ siblingInventoryCalls++; return [{kind:"mcp",name:"sibling",identity:"fixture"}] }})
  await execute("diff")
  assert.match(messages.at(-1),/нужны подключения основного дерева/)
  await siblingNotify("session")
  assert.equal(siblingInventoryCalls,0)
  await execute("")
  assert.match(messages.at(-1),/основном дереве/)
  assert.doesNotMatch(JSON.stringify([events,messages]),/private-secret/)
})
