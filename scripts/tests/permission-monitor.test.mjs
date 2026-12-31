import {test} from "node:test"
import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {createMonitor} from "../../src/permissions/monitor.ts"
import {fileListStages,literalProgram,policyForLaunch,resolveOperation} from "../../src/permissions/decision.ts"
import {createAudit} from "../../src/permissions/audit.ts"
import {registerProjectPermissions} from "../../src/project-permission-hooks.ts"
import {readers,writers} from "../../src/permissions.ts"

function fixture(t, policy, extra = {}) {
  const root = mkdtempSync(join(tmpdir(),"monitor-"))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  mkdirSync(join(root,".opencode/logs"),{recursive:true})
  if (policy) writeFileSync(join(root,".muagba/permissions/base.yaml"),policy)
  const audit = createAudit(root)
  const monitor = createMonitor({root,main:root,mode:"day",night:()=>false,projectMode:true,
    ...policyForLaunch(root,"day"),metadata:()=>({role:"build"}),write:audit.write,
    defer:()=>assert.fail("unexpected defer"),...extra})
  return {root,monitor,audit}
}

test("daytime file lists preserve explicit restrictions and opaque syntax",async t=>{
  const {root}=fixture(t,`version: 1
allow: [{shell: 'wc *'}, {shell: 'node --test *'}]
ask: [{shell: 'wc -l private/*'}]
deny: [{shell: 'tail -2'}, {shell: 'wc -l src/config.ts'}]
`)
  const {layers}=policyForLaunch(root,"day")
  const check=async(command,day=true,role="build")=>
    (await resolveOperation(layers,"shell",[command],role,undefined,day)).effect
  const clean=fixture(t,"version: 1\nallow: [{shell: 'wc *'}]\n")
  const day=policyForLaunch(clean.root,"day").layers
  assert.equal((await resolveOperation(day,"shell",["wc -l src/pipeline*.ts scripts/tests/*pipeline*"],
    "build",undefined,true)).effect,"allow")
  assert.equal(await check("wc -l src/config.ts"),"deny")
  assert.equal(await check("wc -l src/confi*.ts"),"deny")
  const bare=fixture(t,"version: 1\ndeny: [{shell: 'wc -l docs/AGENTS.md'}]\n")
  const restricted=await resolveOperation(policyForLaunch(bare.root,"day").layers,
    "shell",["wc -l docs/A*.md | head -1"],"build",undefined,true)
  assert.equal(restricted.effect,"deny")
  assert.ok(restricted.trace.length)
  assert.equal(await check("wc -l src/pipeline*.ts scripts/tests/*pipeline*"),"allow")
  assert.equal(await check("wc -l private/*.ts"),"ask")
  assert.equal(await check("node --test scripts/tests/*.mjs | tail -2"),"deny")
  assert.equal(await check("wc -l docs/a.md | tail -2 2>&1"),"deny")
  assert.equal(await check("wc -l docs/a.md | tail 2>&1 -2"),"deny")
  assert.equal(await check("wc -l src/*.ts",false),"ask")
  assert.equal(await check("wc -l src/*.ts",true,"researcher"),"ask")
  for (const command of ["wc -l src/.. src/*.ts","wc -l *.txt","wc -l ../*.txt","wc -l src/**/*.ts","wc -l src/$(id)*",
    "wc -l src/* > out","wc -l src/* | sh","wc -l src/*; sh","wc -l src/*\nsh","node scripts/*.js"])
    assert.equal(fileListStages(command),null,command)
})

test("glob restrictions respect suffixes and the final covering layer",async t=>{
  const {root}=fixture(t,"version: 1\nallow: [{shell: 'wc *'}]\ndeny: [{shell: 'wc -l src/*.md'}]\n")
  const check=async command=>resolveOperation(policyForLaunch(root,"day").layers,
    "shell",[command],"build",undefined,true)
  assert.equal((await check("wc -l src/*.ts")).effect,"allow")
  assert.equal((await check("wc -l src/*.md")).effect,"deny")
  assert.equal((await check("wc -l src/a*")).effect,"deny")
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\ndeny: [{shell: 'wc -l src/*'}]\n")
  mkdirSync(join(root,".muagba/local"))
  for (const effect of ["ask","allow"]) {
    writeFileSync(join(root,".muagba/local/permissions.yaml"),`version: 1\n${effect}: [{shell: 'wc -l src/*'}]\n`)
    const result=await check("wc -l src/*.ts")
    assert.equal(result.effect,effect)
    assert.equal(result.source,".muagba/local/permissions.yaml")
  }
})

test("questions identify the requesting layer without copying arguments to the audit",async t=>{
  const rows=[]
  const {monitor}=fixture(t,"version: 1\n",{write:row=>rows.push(row)})
  for(const [action,original,reason,label] of [
    ["shell","ask","native-ask","OpenCode"],
    ["muagba_project_operation","ask","project-approval","MUAGBA"],
    ["shell","allow","guard-ask","MUAGBA"],
  ]){
    const event={sessionID:"s",agent:"build",action,resources:["private-argument"],effect:original}
    await monitor.evaluate(async e=>{e.effect="ask"})(event)
    assert.equal(event.effect,"ask")
    assert.ok(event.message.includes(label))
    assert.equal(rows.at(-1).reason,reason)
    assert.ok(!JSON.stringify(rows).includes("private-argument"))
  }
})

test("service diagnostics validate all properties without overriding native restrictions",async t=>{
  for (const projectMode of [true,false]) {
    const {monitor}=fixture(t,undefined,{projectMode})
    const evaluate=monitor.evaluate(async()=>{})
    for (const [command,expected] of [
      ["systemctl --user show demo.slice -p TasksCurrent -p MemoryCurrent","allow"],
      ["systemctl status demo.service --no-pager","allow"],
      ["systemctl --user show demo -p ActiveState,Environment","ask"],
      ["systemctl show demo -p MemoryPeak -p EnvironmentFiles","ask"],
      ["systemctl show demo -p MemoryCurrent --property=","ask"],
      ["systemctl --user show demo -p TasksCurrent --host=remote","ask"],
    ]) for (const effect of ["allow","ask","deny"]) {
      const event={sessionID:"s",agent:"build",action:"shell",resources:[command],effect}
      await evaluate(event)
      assert.equal(event.effect,effect==="allow"?expected:effect,command)
    }
  }
})

async function project(t, yaml, extra) {
  const {root,monitor,audit} = fixture(t,yaml,extra)
  const hooks = {}
  let requests = 0
  const hook = (name,run)=>{ hooks[name] = run }
  await registerProjectPermissions({session:{hook},tool:{hook},permission:{hook,assert:()=>requests++},shell:{hook}},
    {monitor,root,main:root,pluginRoot:root,night:()=>false,policy:{version:2,allow:[],ask:[],deny:[]}})
  async function check(action,resource) {
    const source = {id:"tool1",messageID:"message1"}
    const event = {agent:"build",sessionID:"session1",action,resources:[resource],source,effect:"allow"}
    await hooks["execute.before"]({...event,...source,tool:action,input:action==="shell"?{command:resource}:{}})
    await hooks.evaluate(event)
    return [requests,event.effect]
  }
  return {check,audit,hooks,monitor,requests:()=>requests}
}

test("trusted tool without a connection consumes only a matching, answered request",async t=>{
  let connection
  const {hooks,monitor,requests}=await project(t,
    "version: 1\nunmatched: allow\nask: [{tool: example_ask}, {tool: example_other}]\n",
    {connection:async()=>connection})
  const source={type:"tool",id:"a",messageID:"message"}
  const input={value:1}
  const request={sessionID:"session",agent:"build",source,action:"example_ask",resources:["*"],metadata:{input}}
  async function ask(id,reply="once") {
    await hooks["execute.after"]({...source,sessionID:"session",tool:request.action})
    const event={...request,effect:"allow"}
    await hooks.evaluate(event)
    assert.equal(event.effect,"ask")
    assert.equal(event.metadata.required,true)
    monitor.observe({type:"permission.asked",data:{...request,id}})
    monitor.observe({type:"permission.replied",data:{sessionID:"session",requestID:id,reply}})
  }
  const before=(changes={})=>hooks["execute.before"]({...source,sessionID:"session",agent:"build",
    tool:request.action,input,...changes})
  await ask("first")
  await before()
  assert.equal(requests(),0)
  await before()
  assert.equal(requests(),1)
  let count=1
  for (const change of [{input:{value:2}},{tool:"example_other"},{id:"b"},{messageID:"m"},{sessionID:"other"}]) {
    await ask(`req-${count}`)
    await before(change)
    assert.equal(requests(),++count)
  }
  await ask("rejected","reject")
  await before()
  assert.equal(requests(),++count)
  await ask("replaced")
  connection={source:"plugin",effect:"ask",authoritative:true}
  await before()
  assert.equal(requests(),++count)
  await ask("unknown")
  await before()
  assert.equal(requests(),++count)
})

test("trusted direct asks require a one-shot assertion even with no source or metadata",async t=>{
  const {hooks,requests}=await project(t,"version: 1\nunmatched: allow\nask: [{tool: example_ask}]\n")
  for (const [action,effect] of [["narta_update_task","allow"],["example_ask","allow"],["native","ask"]]) {
    const event={agent:"build",sessionID:"s",action,resources:["*"],effect}
    await hooks.evaluate(event)
    assert.equal(event.effect,"allow")
  }
  assert.equal(requests(),3)
})

test("trusted project permits new actions, but preserves asks, role limits and native denials",async t=>{
  const {hooks,requests,check}=await project(t,`version: 1
unmatched: allow
ask: [{shell: 'inspect private'}]
deny: [{shell: 'blocked *'}]
`,{saved:async()=>true})
  for (const command of ["new-tool --help","new-tool | head -1","python3 - <<'PY'\nprint(1)\nPY"])
    assert.deepEqual(await check("shell",command),[0,"allow"])
  assert.deepEqual(await check("new_plugin_run","*"),[0,"allow"])
  assert.deepEqual(await check("narta_get_task","*"),[0,"allow"])
  await assert.rejects(check("shell","new-tool | blocked file"),/запрещено/)
  for (const agent of [...readers,...writers]) {
    const evaluate=async(action,resource,effect="allow")=>{
      const event={agent,sessionID:"test",action,resources:[resource],effect,metadata:{input:{}}}
      await hooks.evaluate(event)
      if(event.effect==="ask")assert.equal(event.metadata.required,true)
      return event.effect
    }
    assert.equal(await evaluate("shell","new-program"),"allow")
    assert.equal(await evaluate("shell","inspect private"),"ask")
    assert.equal(await evaluate("shell","blocked file"),"deny")
    assert.equal(await evaluate("new_plugin_run","*","deny"),"deny")
    assert.equal(await evaluate("new_plugin_run","*","ask"),"ask")
    assert.equal(await evaluate("narta_update_task","*"),"ask")
    assert.equal(await evaluate("narta_new_method","*"),"ask")
    assert.equal(await evaluate("narta-agent_update_task","*"),"allow")
    assert.equal(await evaluate("edit","a"),readers.has(agent)?"deny":"allow")
  }
  assert.equal(requests(),0)
})

test("trusted pipeline approval covers one exact scanner request only",async t=>{
  const {hooks}=await project(t,"version: 1\nunmatched: allow\nask: [{shell: 'inspect private'}]\n")
  const source={type:"tool",id:"a",messageID:"message"}
  const common={sessionID:"session",agent:"build"}
  const command="inspect private | head -1"
  const before=()=>hooks["execute.before"]({...common,...source,tool:"shell",input:{command}})
  const scan=async(extra={})=>{
    const event={...common,source,action:"shell",resources:["inspect private","head -1"],
      effect:"ask",metadata:{input:{command}},...extra}
    await hooks.evaluate(event)
    return event.effect
  }
  await before()
  assert.equal(await scan(),"allow")
  assert.equal(await scan(),"ask")
  for(const extra of [{source:{...source,id:"b"}},{resources:["inspect private"]},
    {resources:["head -1","inspect private"]},{resources:["inspect private","head -2"]},
    {metadata:{input:{command,workdir:"other"}}},{metadata:{input:{command:command+"2"}}}]) {
    await before()
    assert.equal(await scan(extra),"ask")
  }
  await before()
  await hooks["execute.after"]({...common,...source,tool:"shell"})
  assert.equal(await scan(),"ask")
})

test("trusted interpreter inputs end at the first literal delimiter",async t=>{
  const {hooks,requests}=await project(t,"version: 1\nunmatched: allow\n")
  const programs=[
    "python3 -B - <<'PY'\nprint('gh pr create --help')\nPY",
    "node --input-type=module <<'JS'\nconst rows=[];rows.push(1)\nJS",
    "TMPDIR=$PWD node --input-type=module -e 'const rows=[];rows.push(1)'",
    "TMPDIR=/tmp node --import 'data:text/javascript,void 0' --input-type=module <<'JS'\n[].push(1)\nJS",
    `env -i PATH=/usr/bin:/bin HOME="$PWD" GIT_CEILING_DIRECTORIES="$PWD" python3 -B - <<'PY'\nprint('push')\nPY`,
    `env -i PATH=/usr/bin:/bin HOME="$PWD" node --input-type=module - <<'JS'\n[].push(1)\nJS`,
  ]
  for(const command of programs) {
    assert.ok(literalProgram(command,true))
    assert.equal(literalProgram(command+"\ngit push origin main",true),null)
    await hooks["execute.before"]({tool:"shell",input:{command},sessionID:"s",agent:"reviewer-deep"})
  }
  assert.equal(requests(),0)
  assert.equal(literalProgram(programs[0]),null)
  assert.equal(literalProgram(programs[0]+"\ngit push origin main\nPY",true),null)
  assert.equal(literalProgram("TMPDIR=$(git push origin main) "+programs[1],true),null)
  assert.equal(literalProgram('env -i HOME="$(other)" '+programs[1],true),null)
  assert.equal(literalProgram("env -i PATH=/bin; "+programs[1],true),null)
  assert.equal(literalProgram("env -i PATH=/bin sh -c "+programs[1],true),null)
})

test("trust retains connection boundaries, explicit role rules and night deferral",async t=>{
  const {root}=fixture(t,"version: 1\nunmatched: allow\n")
  mkdirSync(join(root,".muagba/permissions/roles"))
  writeFileSync(join(root,".muagba/permissions/roles/researcher.yaml"),"version: 1\ndeny: [{shell: 'git commit *'}]\n")
  const {layers}=policyForLaunch(root,"night")
  const check=(role,command)=>resolveOperation(layers,"shell",[command],role)
  assert.equal((await check("researcher","git commit -m example")).effect,"deny")
  assert.equal((await check("implementer","git commit -m example")).effect,"allow")
  const lookup=connection=>resolveOperation(layers,"fixture_test",["*"],"build",async()=>connection)
  const fallback={effect:"ask",source:"fixture",layer:"fallback"}
  assert.equal((await lookup(fallback)).effect,"allow")
  assert.equal((await lookup({...fallback,boundary:{effect:"ask",source:"identity"}})).effect,"ask")
  assert.equal((await lookup({...fallback,layer:"connection"})).effect,"ask")
  assert.equal((await lookup({authoritative:true,effect:"deny",source:"missing"})).effect,"deny")
  const deferred=[]
  const monitor=createMonitor({root,main:root,mode:"night",night:()=>true,layers,metadata:()=>({}),
    write:()=>{},defer:(action)=>deferred.push(action)})
  const event={agent:"build",sessionID:"session",action:"narta_update_task",resources:["*"],effect:"allow"}
  await monitor.evaluate(async()=>{})(event)
  assert.equal(event.effect,"deny")
  assert.deepEqual(deferred,["narta_update_task"])
})

test("quoted stdin uses the explicit interpreter grant for one daytime command",async t=>{
  const rules = "version: 1\nallow: [{shell: 'python3 *'}, {shell: 'node *'}]\n"
  const safe = await project(t,rules)
  const python = "python3 - <<'PY'\nprint('ok')\nPY"
  for (const command of [python,python.replace("python3 -","python3 -u -"), "node --input-type=module - <<'JS'\nconsole.log(1)\nJS\n"])
    assert.deepEqual(await safe.check("shell",command),[0,"allow"])
  for (const command of [python+"\nother\nPY",python.replace("'PY'","PY"),python+"\nother"]) {
    const p = await project(t,rules)
    assert.ok((await p.check("shell",command))[0] > 0)
  }
  const restricted = await project(t,rules+"deny: [{shell: 'python3 -'}]\n")
  await assert.rejects(restricted.check("shell",python),/запрещено/)
  await assert.rejects(restricted.check("shell",python.replace("python3 -","python3 -u -")),/запрещено/)
})

test("only explicit build rules admit API pipelines, listings and test logs",async t=>{
  const {root}=fixture(t,"version: 1\nallow: [{shell: 'ls *'}, {shell: 'node *'}]\n")
  const sample="ls -ld /tmp/test-*"
  const check=(cmd,day=true)=>resolveOperation(policyForLaunch(root,"day").layers,"shell",[cmd],"build",undefined,day)
  assert.equal((await check(sample)).effect,"ask")
  mkdirSync(join(root,".muagba/permissions/roles"))
  writeFileSync(join(root,".muagba/permissions/roles/build.yaml"),`version: 1
allow: [{shell: 'opencode *'}, {shell: 'python3 *'}, {shell: 'ls *'}, {shell: 'node *'}, {shell: 'head *'}, {shell: 'git diff *'}, {shell: 'git merge-base *'}, {shell: 'git log *'}, {shell: 'git rev-parse *'}]
deny: [{shell: 'head -c 10'}]
`)
  const api='opencode api get "/api/session/$OPENCODE_SESSION_ID/message?limit=100"'
  const log="node --test scripts/tests/a.mjs > /tmp/test.log 2>&1"
  const diff = "git diff --stat $(git merge-base origin/main origin/develop) origin/main | head -32"
  assert.equal((await check(diff.replace("merge-base","push"))).effect,"ask")
  assert.equal((await check("git diff --stat --output=out -- src/*")).effect,"ask")
  for (const cmd of [sample,api+" | head -c 400",api+" | python3 -c 'print(1)'",log,diff,
    "git rev-parse v0.8.1^\\{commit\\}","ls -d ~/.cache/opencode/* | head -32",
    "ls -ld ~/.cache/opencode/npm ~/.local/share/opencode/*plugin*",
    "git diff --stat origin/main -- .github/workflows package*.json","python3 ~/tools/test.py --preview",
    "git diff --stat origin/develop..HEAD -- .github scripts/release* tests/e2e",
    "git log -8 --oneline --first-parent release/v0.9.0~3","ls -d ~/develop/*opencode* ~/develop/*/*opencode*"]) {
    assert.equal((await check(cmd)).effect,"allow",cmd)
    assert.equal((await check(cmd,false)).effect,"ask",cmd)
    assert.equal((await check(cmd+"; other")).effect,"ask",cmd)
  }
  assert.equal((await check(api+" | head -c 10")).effect,"deny")
  for (const cmd of [api.replace("$OPENCODE_SESSION_ID","$(other)"),api+" | sh",log.replace("/tmp/","../"),
    log.replace("a.mjs","$(other)"),"ls -lh ~/other/*","ls -d ~/.cache/opencode/* | other",
    "git rev-parse $(other)^\\{commit\\}"])
    assert.equal((await check(cmd)).effect,"ask",cmd)
})

function diffPolicy(t, effect, mode="day") {
  const {root}=fixture(t,"version: 1\n")
  mkdirSync(join(root,".muagba/permissions/roles"))
  mkdirSync(join(root,".muagba/local"))
  writeFileSync(join(root,".muagba/permissions/roles/build.yaml"),
    "version: 1\nallow: [{shell: 'git diff *'}, {shell: 'tail *'}, {shell: 'git status *'}]\n")
  writeFileSync(join(root,".muagba/local/permissions.yaml"),
    `version: 1\n${effect}: [{shell: 'git diff --stat HEAD -- src/config.ts'}, {shell: 'tail -2'}]\n`)
  const {layers}=policyForLaunch(root,mode)
  return async (command,cwd=root)=>(await resolveOperation(layers,"shell",[command],"build",undefined,mode==="day",cwd)).effect
}

test("quoted Git globs and personal operand restrictions survive day and night",async t=>{
  for (const mode of ["day","night"]) for (const effect of ["ask","deny"]) {
    const check=diffPolicy(t,effect,mode)
    const prefix="git diff --stat HEAD -- "
    for (const path of ["'src/*.ts'",'"src/*.ts"',"src/config.ts"]) {
      for (const files of [`README.md ${path}`,`${path} README.md`])
        assert.equal(await check(prefix+files),effect,`${mode}: ${files}`)
    }
    assert.equal(await check(prefix+"README.md 'src/*.md'"),"allow")
    for (const stage of ["tail -2 2>&1","tail 2>&1 -2"])
      assert.equal(await check(`git status -sb | ${stage}`),effect,mode)
  }
})

test("Git pathspecs selecting a restricted file keep its personal rule",async t=>{
  const {root}=fixture(t)
  const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim()
  git("init","-q")
  mkdirSync(join(root,"src"))
  writeFileSync(join(root,"src/config.ts"),"before\n")
  git("add","src/config.ts")
  git("-c","user.name=test","-c","user.email=test@example.invalid","commit","-qm","fixture")
  writeFileSync(join(root,"src/config.ts"),"after\n")
  const paths=["src/c?nfig.ts",":(glob)src/confi*.ts",":(top,glob)src/**/config.ts",
    "src/c[oa]nfig.ts","src/co[[:lower:]]fig.ts",":/src/config.ts",":(icase)SRC/CONFIG.TS",
    "src/../src/config.ts","src","./src/",".","src/c\\onfig.ts",":(glob)src/c\\onfi*.ts",
    "src/[!sg]*.ts",":(glob)src/??????.ts",":(glob)src/[ac]onfig.ts","*.ts",":(icase)src/[[:upper:]]*.ts",
    ":(glob)src/[^]]onfig.ts",":(glob)src/[!\\w]onfig.ts"]
  const unrelated=["src/c?nfig.md",":(glob)docs/*.ts","docs",":(literal)src/c?nfig.ts",":(exclude)docs",
    ":(glob)src/????.ts",":(glob)src/[sg]*.ts",":(literal)src/*.ts",":(glob)*.ts",
    "src/[!c]*.ts","src/co[[:digit:]]fig.ts",":(literal)src/c\\onfig.ts","src/\\*.ts",
    "src/config.ts/","src/*/",":(glob)src/**/onfig.ts",":(glob)src/[\\w]onfig.ts"]
  assert.equal(git("diff","--name-only","HEAD","--",":(exclude)docs"),"src/config.ts")
  for (const path of [...paths,...unrelated])
    assert.equal(git("diff","--name-only","HEAD","--","README.md",path),
      paths.includes(path)?"src/config.ts":"",path)
  for (const mode of ["day","night"]) for (const effect of ["ask","deny"]) {
    const check=diffPolicy(t,effect,mode)
    assert.equal(await check("git diff --stat HEAD -- ':(exclude)docs'"),effect)
    for (const path of [...paths,...unrelated]) {
      for (const files of [`README.md '${path}'`, /[\\!]/.test(path) ? `'${path}' README.md` : `"${path}" README.md`])
        assert.equal(await check("git diff --stat HEAD -- "+files),
          paths.includes(path)?effect:"allow",`${mode} ${effect}: ${files}`)
    }
  }
})

test("Git exclusions are local to the command and respect worktree attributes",async t=>{
  const {root}=fixture(t)
  const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim()
  git("init","-q")
  mkdirSync(join(root,"src"))
  writeFileSync(join(root,"src/config.ts"),"before\n")
  git("add","src/config.ts")
  git("-c","user.name=test","-c","user.email=test@example.invalid","commit","-qm","fixture")
  writeFileSync(join(root,"src/config.ts"),"after\n")
  const command="git diff --stat HEAD -- README.md ':(glob)src/c*.ts'"
  const excluded=command+" ':(exclude)src/config.ts'"
  for (const generated of [false,true]) {
    writeFileSync(join(root,".gitattributes"),generated?"src/config.ts generated\n":"")
    const positive=":(glob,attr:generated)src/c*.ts"
    const negative=":(exclude,attr:generated)src/config.ts"
    assert.equal(git("diff","--name-only","HEAD","--",positive),generated?"src/config.ts":"")
    assert.equal(git("diff","--name-only","HEAD","--",":(glob)src/c*.ts",negative),generated?"":"src/config.ts")
    for (const mode of ["day","night"]) for (const effect of ["ask","deny"]) {
      const check=diffPolicy(t,effect,mode)
      assert.equal(await check(`${command} && ${excluded}`,root),effect)
      assert.equal(await check(`${excluded} && ${command}`,root),effect)
      assert.equal(await check(excluded,root),"allow")
      assert.equal(await check(`${command} '${negative}'`,root),generated?"allow":effect)
      assert.equal(await check(`git diff --stat HEAD -- README.md '${positive}'`,root),generated?effect:"allow")
    }
  }
})

test("git diff checks each path against personal rules regardless of order",async t=>{
  for (const effect of ["deny","ask"]) {
    const check=diffPolicy(t,effect)
    const prefix="git diff --stat HEAD -- "
    for (const path of ["src/*.ts","src/config.ts","./src/confi*.ts"]) {
      for (const files of [path,`README.md ${path}`,`${path} README.md`])
        assert.equal(await check(prefix+files),effect,files)
    }
    assert.equal(await check(prefix+"README.md src/*.md"),"allow")
  }
})

test("descriptor redirects preserve personal rules on ordinary pipeline stages",async t=>{
  for (const effect of ["deny","ask"]) {
    const check=diffPolicy(t,effect)
    for (const prefix of ["git diff --stat HEAD -- README.md","git status -sb"]) {
      for (const stage of ["tail -2","tail -2 2>&1","tail 2>&1 -2"])
        assert.equal(await check(`${prefix} | ${stage}`),effect,stage)
      assert.equal(await check(`${prefix} | tail -3 2>&1`),"allow")
    }
  }
})

test("each operand retains its own restriction and personal override",async t=>{
  for (const effect of ["ask","deny"]) {
    const {root}=fixture(t,`version: 1
allow: [{shell: 'wc *'}, {shell: 'head -1'}]
${effect}: [{shell: 'wc -l src/config.ts'}, {shell: 'wc -l src/private.md'}]
`)
    const check=async files=>(await resolveOperation(policyForLaunch(root,"day").layers,
      "shell",["wc -l "+files],"build",undefined,true)).effect
    for (const files of ["src/config.ts src/*.ts","src/*.ts src/config.ts","src/a.ts src/config.ts",
      "src/*.ts docs/*.md","docs/*.md src/*.ts | head -1","src/config.ts src/*.md"])
      assert.equal(await check(files),effect,files)
    for (const neighbour of ["./README.md",".gitignore","./.hidden/file","'two words'","../README","имя.txt","-x"]) {
      for (const files of [`src/config.ts ${neighbour}`,`${neighbour} src/config.ts`,
        `src/*.ts ${neighbour}`,`${neighbour} src/*.ts`])
        assert.equal(await check(files),effect,files)
    }
    mkdirSync(join(root,".muagba/local"))
    for (const override of ["allow","ask"]) {
      writeFileSync(join(root,".muagba/local/permissions.yaml"),
        `version: 1\n${override}: [{shell: 'wc -l src/config.ts'}]\n`)
      for (const files of ["src/config.ts","src/*.ts","src/confi*.ts","src/config.ts src/*.ts",
        "docs/*.md src/*.ts | head -1"]) assert.equal(await check(files),override,files)
      const explanation=await resolveOperation(policyForLaunch(root,"day").layers,
        "shell",["wc -l src/*.ts"],"build",undefined,true)
      assert.equal(explanation.source,".muagba/local/permissions.yaml")
      assert.equal(explanation.trace.at(-1).effect,override)
      assert.equal(await check("src/*.ts src/*.md"),effect)
      assert.equal(await check("src/*"),effect)
    }
  }
})

test("an unmatched tail retains the project fallback for audit rows 70, 133–134 and 138–139",async t=>{
  const {root}=fixture(t,"version: 1\nallow: [{shell: 'node --test *'}]\n")
  const {layers}=policyForLaunch(root,"day")
  for (const command of ["node --test scripts/tests/permission-update.test.mjs | tail -25",
    "node --test scripts/tests/permission*.test.mjs scripts/tests/pipeline.test.mjs | tail -25",
    "node --test scripts/tests/permission*.test.mjs scripts/tests/pipeline.test.mjs | tail -9"]) {
    const result=await resolveOperation(layers,"shell",[command],"build",undefined,true)
    assert.deepEqual(result,layers.decide("shell",command.split(" | ")[1],"build"))
  }
})

test("file checks survive tabs, quoted neighbours and opaque pipelines",async t=>{
  for (const effect of ["ask","deny"]) {
    const {root}=fixture(t,`version: 1
allow: [{shell: 'wc *'}, {shell: 'head *'}, {shell: 'tail *'}]
${effect}: [{shell: 'wc -l src/config.ts'}, {shell: 'tail -2'}]
`)
    const {layers}=policyForLaunch(root,"day")
    const check=async command=>resolveOperation(layers,"shell",[command],"build",undefined,true)
    for (const sep of [" ","\t","  \t "]) {
      for (const neighbour of [".gitignore","./README.md","'two | words'",'"two\nwords"',"имя.txt","docs/*.md"]) {
        for (const args of [`src/config.ts${sep}${neighbour}`,`${neighbour}${sep}src/config.ts`,
          `${neighbour}${sep}src/*.ts`,`src/*.ts${sep}${neighbour}`]) {
          for (const prefix of ["wc -l ",`wc${sep}-l${sep}`]) {
            const decision=await check(prefix+args)
            assert.equal(decision.effect,effect,prefix+args)
            assert.ok(decision.trace.some(rule=>rule.effect===effect),prefix+args)
          }
        }
        for (const op of ["|","&&",";"]) {
          const command=`wc -l docs/*.md${sep}${neighbour} ${op} tail${sep}-2`
          const decision=await check(command)
          assert.equal(decision.effect,effect,command)
          assert.ok(decision.trace.some(rule=>rule.effect===effect),command)
        }
      }
    }
    assert.equal((await check("wc -l 'text | tail -2' README.md")).effect,"allow")
  }
})

test("descriptor duplication creates no stage and personal provenance survives resource ordering",async t=>{
  const {root}=fixture(t,`version: 1
allow: [{shell: 'wc *'}, {shell: 'head *'}]
deny: [{shell: 'tail -2'}]
`)
  mkdirSync(join(root,".muagba/local"))
  writeFileSync(join(root,".muagba/local/permissions.yaml"),"version: 1\nallow: [{shell: 'tail -2'}]\n")
  const {layers}=policyForLaunch(root,"day")
  const {check}=await project(t,"version: 1\nallow: [{shell: 'wc *'}, {shell: 'head *'}]\n")
  for (const suffix of [""," | head -1"])
    assert.deepEqual(await check("shell","wc -l docs/a.md 2>&1"+suffix),[0,"allow"])
  for (const resources of [["head -1","tail -2","wc -l docs/*.md"],["wc -l docs/*.md","head -1","tail -2"]]) {
    const result=await resolveOperation(layers,"shell",resources,"build",undefined,true)
    assert.equal(result.effect,"allow")
    assert.equal(result.source,".muagba/local/permissions.yaml")
  }
})

test("a compound command explains its personal exception and retains other restrictions",async t=>{
  const {root}=fixture(t,`version: 1
allow: [{shell: 'wc *'}, {shell: 'head *'}]
deny: [{shell: 'wc -l src/config.ts'}, {shell: 'tail -2'}]
`)
  mkdirSync(join(root,".muagba/local"))
  for (const effect of ["allow","ask"]) {
    writeFileSync(join(root,".muagba/local/permissions.yaml"),
      `version: 1\n${effect}: [{shell: 'wc -l src/config.ts'}]\n`)
    const {layers}=policyForLaunch(root,"day")
    for (const resources of [["wc -l src/*.ts | head -1"],["wc -l docs/a.md src/*.ts"],
      ["wc -l src/*.ts docs/a.md"],["head -1","wc -l src/*.ts"],["wc -l src/*.ts","head -1"]]) {
      const decision=await resolveOperation(layers,"shell",resources,"build",undefined,true)
      assert.equal(decision.effect,effect)
      assert.equal(decision.source,".muagba/local/permissions.yaml")
      assert.equal(decision.trace.at(-1).file,decision.source)
    }
    const blocked=await resolveOperation(layers,"shell",["wc -l src/*.ts | tail -2"],"build",undefined,true)
    assert.equal(blocked.effect,"deny")
    assert.ok(blocked.trace.some(rule=>rule.file===".muagba/local/permissions.yaml"))
    assert.equal(blocked.trace.at(-1).effect,"deny")
  }
})

test("an unmatched final stage delegates while preserving personal evidence",async t=>{
  const {root}=fixture(t,"version: 1\nallow: [{shell: 'wc *'}]\ndeny: [{shell: 'wc -l src/config.ts'}]\n")
  const personal=".muagba/local/permissions.yaml"
  mkdirSync(join(root,".muagba/local"))
  writeFileSync(join(root,personal),"version: 1\nallow: [{shell: 'wc -l src/config.ts'}]\n")
  const policy=policyForLaunch(root,"day")
  const resources=["wc -l src/*.ts | tail -25"]
  const result=await resolveOperation(policy.layers,"shell",resources,"build",undefined,true)
  assert.equal(result.effect,"ask")
  assert.deepEqual(result.trace,[])
  assert.ok(result.relatedRules.some(rule=>rule.file===personal && rule.effect==="allow"))
  const rows=[]
  const monitor=createMonitor({root,main:root,mode:"day",night:()=>false,projectMode:true,
    ...policy,metadata:()=>({role:"build"}),write:row=>rows.push(row),defer:()=>assert.fail()})
  const event={sessionID:"s",agent:"build",action:"shell",resources,effect:"allow"}
  await monitor.evaluate(async (_,decision)=>{assert.equal(decision,undefined)})(event)
  assert.equal(event.effect,"allow")
  assert.ok(rows.at(-1).rules.some(rule=>rule.file===personal && rule.effect==="allow"))
})

test("multi-file test and Git invocations keep restrictions on later operands",async t=>{
  for (const prefix of ["node --test","node --test --test-reporter=dot","git add","git commit -m 'message' --"]) {
    const {root}=fixture(t,`version: 1
allow: [{shell: "${prefix} *"}]
deny: [{shell: "${prefix} src/private.ts"}]
`)
    const {layers}=policyForLaunch(root,"day")
    for (const files of ["docs/*.ts src/private.ts","src/private.ts docs/*.ts","docs/*.ts src/*.ts"]) {
      const {effect}=await resolveOperation(layers,"shell",[`${prefix} ${files}`],"build",undefined,true)
      assert.equal(effect,"deny",`${prefix} ${files}`)
    }
  }
})

test("file list confirmation is requested once by the native shell, including YAML ask",async t=>{
  const {root,monitor}=fixture(t,"version: 1\nask: [{shell: 'wc -l private/*'}]\n")
  const template=[{action:"*",resource:"*",effect:"ask"}]
  writeFileSync(join(root,"opencode.jsonc"),JSON.stringify({permissions:template}))
  const hooks={}
  const hook=(name,fn)=>{hooks[name]=fn}
  await registerProjectPermissions({session:{hook},tool:{hook},permission:{hook,assert:()=>assert.fail("double prompt")},shell:{hook}},
    {monitor,root,main:root,pluginRoot:root,night:()=>false,policy:{version:2,allow:[],ask:[],deny:[]},
      template,nativeShellAssertion:true})
  const source={id:"x",messageID:"m",type:"tool"}
  for(const command of ["wc -l private/*.ts","wc -l private/*.ts | head -1"]) for(const effect of ["allow","ask","deny"]){
    const event={agent:"build",sessionID:"s",action:"shell",resources:[command],source,effect}
    await hooks["execute.before"]({...event,...source,tool:"shell",input:{command}})
    await hooks.evaluate(event)
    assert.equal(event.effect,effect==="deny"?"deny":"ask")
  }
})

test("project hook accepts approved service and disk checks without another prompt",async t=>{
  const {check}=await project(t)
  for (const command of ["df -h .","systemctl --user show demo.slice -p MemoryPeak -p TasksCurrent",
    "systemctl status demo.service","systemctl --user list-units --no-legend"])
    assert.deepEqual(await check("shell",command),[0,"allow"],command)
})

test("saved MCP consent covers a YAML ask only behind a permissive connection",async t=>{
  let binding = "allow", saved = true
  const {root} = fixture(t,"version: 1")
  const action = "narta-agent_get_task"
  writeFileSync(join(root,".muagba/permissions/day.yaml"),`version: 1\nask: [{tool: ${action}}]`)
  const monitor = createMonitor({root,main:root,mode:"day",night:()=>false,projectMode:false,
    ...policyForLaunch(root,"day"),metadata:()=>({role:"build"}),write:()=>{},defer:()=>{},
    connection:async()=>({effect:binding,authoritative:true,source:"mcp"}),saved:async()=>saved})
  const evaluate = monitor.evaluate(async()=>{})
  async function check(effect="allow") {
    const event = {sessionID:"s",action,resources:["*"],effect}
    await evaluate(event)
    return event.effect
  }
  assert.equal(await check(),"allow")
  assert.equal(await check("deny"),"deny")
  assert.equal(await check("ask"),"ask")
  saved = false
  assert.equal(await check(),"ask")
  saved = true
  binding = "ask"
  assert.equal(await check(),"ask")
  binding = "deny"
  assert.equal(await check(),"deny")
})

test("V2 asks for every patch order and uses live saved consent before an extra question",async t=>{
  for (const files of [["a","b"],["b","a"]]) {
    const {hooks,requests} = await project(t,"version: 1\nask: [{edit: b}]")
    await hooks["execute.before"]({sessionID:"s",agent:"build",tool:"patch",id:"p",messageID:"m",
      input:{patchText:files.map(name=>`*** Update File: ${name}`).join("\n")}})
    assert.equal(requests(),1)
  }
  const {check} = await project(t,"version: 1\nask: [{shell: 'git status *'}]",
    {saved:async (action,values)=>action==="shell" && values[0]==="git status"})
  assert.deepEqual(await check("shell","git status"),[0,"allow"])
})

test("V2 retains native/local fallback after empty migration and prompts once for YAML ask", async t=>{
  for (const yaml of [undefined,"version: 1"]) {
    const {check} = await project(t,yaml)
    assert.deepEqual(await check("glob","*"),[0,"allow"])
    assert.deepEqual(await check("shell","git status"),[1,"allow"])
  }
  for (const effect of ["allow","ask"]) {
    const {check} = await project(t,`version: 1\n${effect}: [{shell: 'git status'}]`)
    assert.deepEqual(await check("shell","git status"),[effect==="ask"?1:0,"allow"])
  }
})

test("night closure restores prompts; normalized rule, secret-free denial and morning totals", async t=>{
  const {root,monitor,audit} = fixture(t,`version: 1
allow: [{shell: "git *"}, {shell: "git tag *", effect: deny}]
ask: [{shell: "npm install *"}]`,{mode:"night",projectMode:false})
  const evaluate = monitor.evaluate(async()=>{})
  const event = {sessionID:"s", action:"shell",resources:["npm install"],effect:"allow"}
  await evaluate(event)
  assert.equal(event.effect,"ask")
  const before = monitor.before(async()=>assert.fail("unexpected admission"))
  await assert.rejects(before({sessionID:"s",tool:"shell",input:{command:"git status && git tag secret"}}),/запрещено/)
  const report = audit.report()
  assert.equal(report.denials,1)
  assert.equal(report.morning.denials[0].rules.at(-1).effect,"deny")
  assert.equal(report.morning.denials[0].rules.at(-1).group,"allow")
  assert.ok(!JSON.stringify(report).includes("secret"))
  const morning = execFileSync("python3",["scripts/night_report.py",root],{encoding:"utf8"})
  assert.match(morning,/Запретов: 1/)
})

test("unknown provenance never grants a native ask or deny; guard errors and permission replies are distinct", async t=>{
  const {monitor,audit} = fixture(t,"version: 1\nallow: [{shell: '*'}]",{projectMode:false})
  for (const effect of ["ask","deny"]) {
    const event = {sessionID:"s",action:"shell",resources:["git status"],effect}
    await monitor.evaluate(async()=>{})(event)
    assert.equal(event.effect,effect)
  }
  await assert.rejects(monitor.before(async()=>{throw new Error("sensitive")})(
    {sessionID:"s",tool:"shell",input:{command:"git status"}}))
  monitor.observe({type:"permission.asked",data:{id:"q",sessionID:"s",action:"shell",resources:["git status"]}})
  monitor.observe({type:"permission.replied",data:{sessionID:"s",requestID:"q",reply:"always"}})
  const r = audit.report()
  assert.equal(r.blocked,1)
  assert.equal(r.alwaysReplies,1)
  assert.equal(r.saved,null)
  assert.ok(!JSON.stringify(r).includes("sensitive"))
})
