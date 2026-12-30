import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { parse, stringify } from "yaml"

const repo = resolve(import.meta.dirname, "../..")
const policy = {version: 1, profiles: []}

test("V1: changing cwd cannot drop protected path prefixes from operands", async t => {
  const root = mkdtempSync(join(tmpdir(),"operand-cwd-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync("git",["init","-q",root])
  const workdir = join(root,"scripts")
  mkdirSync(workdir)
  writeFileSync(join(workdir,"probe.py"),"")
  writeFileSync(join(workdir,"probe_a.py"),"")
  symlinkSync("scripts/probe.py",join(root,"alias.py"))
  mkdirSync(join(workdir,"nested"))
  symlinkSync("scripts/nested",join(root,"linked"))
  for (const [pattern,expected] of [["^other/","allow"],["^scripts(?:/|$)","ask"],["^scripts/probe","ask"]]) {
    const load = fixture(t,{shell({patterns}) { patterns.protectedPath.source = pattern }})
    const {createPermissionHooks} = await load("permission-hooks")
    const hooks = createPermissionHooks({}, {root, main:root,pluginRoot:repo,permissions:policy,
      invalidPolicy:()=>false,nightMode:()=>false,compiledPermissions:()=>false,logEvent:()=>{},sessionAgent:()=>"build"})
    const source = {id:"call",messageID:"message",type:"tool"}
    const indirect = "rg abc linked/../probe.py"
    await hooks.before({...source,sessionID:"s",tool:"shell",input:{command:indirect}})
    const check = {sessionID:"s",action:"shell",source,resources:[indirect],effect:"allow"}
    await hooks.evaluate(check)
    assert.equal(check.effect,"ask","ambiguous parent after following a symlink")
    for (const path of ["scripts/probe.py","./scripts/probe.py",join(workdir,"probe.py"),"alias.py"]) {
      const command = "rg abc "+path
      await hooks.before({...source,sessionID:"s",tool:"shell",input:{command}})
      const event = {sessionID:"s",action:"shell",source,resources:[command],effect:"allow"}
      await hooks.evaluate(event)
      assert.equal(event.effect,expected,pattern+" "+command)
    }
    for (const command of ["ruff format probe.py","ruff format probe_{a,a}.py","rg abc probe.py"]) {
      await hooks.before({...source,sessionID:"s",tool:"shell",input:{command,workdir}})
      const event = {sessionID:"s",action:"shell",source,resources:[command],effect:"allow"}
      await hooks.evaluate(event)
      assert.equal(event.effect,expected,pattern+" "+command)
    }
  }
})

test("V1: protected unittest targets retain their checkout path after changing cwd", async t => {
  const root = mkdtempSync(join(tmpdir(),"unit-cwd-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync("git",["init","-q",root])
  const dir = join(root,"scripts")
  mkdirSync(dir)
  writeFileSync(join(dir,"test_probe.py"),"")
  const config = {profiles:[{roles:["implementer"],unittestRoots:["scripts"],unittestFlags:["REAL_TESTS=1"]}]}
  const cmd = "REAL_TESTS=1 python3 -m unittest test_probe -q"
  for (const [pattern,allowed] of [["^other/",true],["^scripts(?:/|$)",false],["^scripts/test_probe",false]]) {
    const {projectPython} = await fixture(t,{shell({patterns}) { patterns.protectedPath.source = pattern }})("permissions")
    for (const [cwd,command] of [[dir,cmd],[root,"PYTHONPATH=scripts "+cmd]])
      assert.equal(!!projectPython(config,"implementer",command,root,cwd),allowed,pattern+" "+cwd)
  }
})

test("V1: configured paths apply to staging, Ruff and test runners", async t => {
  for (const changed of [false,true]) {
    const {needsApproval} = await fixture(t,changed ? {shell({patterns}) {
      patterns.protectedPath.source = "README|branch_rules"
    }} : {})("permissions")
    for (const cmd of ["git add README.md","ruff format scripts/branch_rules.py",
      "uv run --no-sync pytest scripts/branch_rules.py","uv run --no-sync pytest scripts/branch_rules.py::test"])
      assert.equal(needsApproval(policy,"build",cmd,repo,false),changed,cmd)
  }
})

test("V1: ps validates only requested fields", async t => {
  const {needsApproval} = await fixture(t,{shell({patterns}) {
    patterns.processField.source = "^user$"
  }})("permissions")
  for (const [args,expected] of [["user",false],["user --sort=user",false],["user --sort=pid",true],["pid",true]])
    assert.equal(needsApproval(policy,"reviewer","ps -eo "+args,repo,true),expected,args)
})

test("V1: pytest executable is selected by policy within the current project", async t => {
  const root = mkdtempSync(join(tmpdir(),"pytest-policy-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync("git",["init","-q",root])
  for (const changed of [false,true]) {
    const {needsApproval} = await fixture(t,changed ? {shell({patterns}) {
      patterns.pytestExecutable.source = "^python3$"
    }} : {})("permissions")
    const ask = bin => needsApproval(policy,"build",`env PYTHONDONTWRITEBYTECODE=1 ${bin} -m pytest -q`,root,true)
    assert.equal(ask("python3"),false)
    assert.equal(ask(join(root,".venv/bin/python")),changed)
    assert.equal(ask(join(root,"python3")),true)
    assert.equal(ask("/another/.venv/bin/python"),true)
  }
  const {inspectionCommand} = await fixture(t)("permissions")
  assert.equal(inspectionCommand("git ls-remote",root),false)
  execFileSync("git",["-C",root,"remote","add","origin","../local"])
  assert.equal(inspectionCommand("git ls-remote",root),true)
})

test("V1: read-only Ruff modes and Docker input flags come from the distribution", async t => {
  const root = mkdtempSync(join(tmpdir(),"ruff-policy-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  writeFileSync(join(root,"sample.py"),"")
  for (const changed of [false,true]) {
    const load = fixture(t,changed ? {shell({patterns}) { patterns.ruffRead.source = "^ruff check$" }} : {})
    const {needsApproval} = await load("permissions")
    const ask = args => needsApproval(policy,"reviewer",`ruff ${args} sample.py`,root,true)
    assert.equal(ask("format --check"),changed)
    assert.equal(ask("check"),false)
    assert.equal(ask("check --fix"),true)
    assert.equal(ask("format"),true)
    const file = join(root,"sample.py")
    const docker = {version:1,profiles:[{roles:["build"],tmpFiles:true,docker:["exec"]}]}
    const check = await fixture(t,{shell(p) {
      p.temporaryRoot = root+"/"
      if (changed) p.patterns.dockerInput.source = "^--interactive "
    }})("permissions")
    const input = flag => check.needsApproval(docker,"build",`docker exec ${flag} app id < ${file}`,root,true)
    assert.equal(input("-i"),changed)
    assert.equal(input("--interactive"),false)
    assert.equal(input("-t"),true)
  }
})

// Each import sees its own complete distribution, not configuration from cwd.
function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), "legacy-shell-"))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  cpSync(join(repo,"src"), join(dir,"src"), {recursive:true})
  cpSync(join(repo,"tests/fixtures"), join(dir,"tests/fixtures"), {recursive:true})
  symlinkSync(join(repo,"node_modules"), join(dir,"node_modules"), "dir")
  for (const [file, change] of Object.entries(changes)) {
    const path = join(dir, "src/permissions/legacy", file+".yaml")
    const doc = parse(readFileSync(path,"utf8"))
    change(doc)
    writeFileSync(path, stringify(doc))
  }
  return name => import(join(dir,name==="permission-hooks" ? "tests/fixtures" : "src",name+".ts"))
}

for (const changed of [false,true]) test(`V1: shipped overrides=${changed}`, async t => {
  const load = fixture(t, changed ? {
    policy(p) {
      p.owner = "lead"
      p.reviewers.push("observer")
      p.access.mergeTree = "none"
      p.access.dockerWrite = "owner"
    },
    shell(p) {
      p.builtinReaders = ["navigator"]
      p.dayExceptions = []
      p.secretExceptions = [".env.sample"]
      p.patterns.stageCommit.source = "^git commit -m approved$"
      p.diagnostics.push({source:"^free --fixture$"})
    },
    routine(p) { p.writes.push("fixture write") },
  } : {})
  const {inspectionCommand, needsApproval, roleRules, readers} = await load("permissions")
  const {branchStage} = await load("policy")
  const {createPermissionHooks} = await load("permission-hooks")
  const {isRoutineShell} = await load("routine-shell")
  const hooks = createPermissionHooks({}, {
    root:tmpdir(), main:tmpdir(), pluginRoot:repo, permissions:policy, invalidPolicy:()=>false, nightMode:()=>false,
    compiledPermissions:()=>false, logEvent:()=>{}, sessionAgent:()=>"observer",
  })
  const ids = []
  hooks.applyBuiltinRoles({update:id=>ids.push(id)}, new Map())
  assert.deepEqual(ids, changed ? ["lead","navigator"] : ["build","general","explore","plan"])
  assert.equal(readers.has("observer"),changed)
  async function evaluate(action,resource) {
    const event = {action,resources:[resource],effect:"allow"}
    await hooks.evaluate(event)
    return event.effect
  }
  assert.equal(await evaluate("edit","a"),changed ? "deny":"allow")
  assert.equal(await evaluate("read","x\\.env"),"deny")
  assert.equal(await evaluate("read",".env.example"),changed ? "deny":"allow")
  assert.equal(await evaluate("read",".env.sample"),changed ? "allow":"deny")
  assert.equal(await evaluate("read",`.env.local/${changed?".env.sample":".env.example"}`),"deny")
  assert.equal(inspectionCommand("cat .env.sample",repo),changed)
  assert.equal(inspectionCommand("cat .env.example",repo),!changed)
  assert.equal(inspectionCommand("cat .env.sample.extra",repo),false)
  assert.equal(needsApproval(policy,"implementer","node index.js",repo,false),changed)
  assert.equal(needsApproval(policy,"implementer","node index.js",repo,true),true)
  assert.equal(isRoutineShell("fixture write",true),changed)
  assert.equal(isRoutineShell("fixture write",false),false)
  assert.equal(needsApproval(policy,"reviewer","free --fixture",repo,true),!changed)
  const merge = "git merge-tree --write-tree --name-only HEAD feature/test"
  assert.equal(needsApproval(policy,"implementer",merge,repo,true),changed)
  assert.equal(needsApproval(policy,"reviewer",merge,repo,true),true)
  const profile = {version:1,profiles:[{roles:["implementer"],docker:["exec"]}]}
  assert.equal(roleRules(profile,"implementer",repo).some(r=>r.resource==="docker exec *"),!changed)
  assert.equal(needsApproval(profile,"implementer","docker exec app id",repo,false),changed)
  const local = effect => branchStage("git commit -m sample",undefined,
    [{action:"shell",resource:"*",effect}],false,true,true)
  assert.equal(local("allow"),changed ? "ask":"allow")
  assert.equal(local("deny"),"deny")
})

for (const [key,commands] of Object.entries({
  gitFiles:["git ls-files","git ls-files README.md","git ls-files '*.ts'","git ls-files 'src/*.ts'","git -C . ls-files '*.ts'"],
  date:["date","date -Is","date +%F","date -u '+%F %T'"],
  sedRead:["sed -n '1p' README.md",'sed -n "1p" README.md'],
  refs:["git branch --list","git tag --list 'v*'"],
  gitReview:["git status --short","git -C . status --short","git -c color.ui=false status --short","git ls-files '*.ts'"],
  logOptions:["git log -G 'abc'","git log -S 'abc'"],
  treeOptions:["git ls-tree --format=abc HEAD","git ls-tree --format 'abc' HEAD"],
  gitFormat:["git ls-tree --format=abc HEAD","git log --format=abc"],
  searchOptions:["rg -g '*.ts' abc","rg --glob '*.ts' abc"],
  protectedPath:["cat README.md","git show HEAD:README.md","git -C . show HEAD:README.md",
    "git -c color.ui=false show HEAD:README.md","git diff -- README.md","git blame README.md",
    "git ls-files 'README.md'","git grep abc -- 'README.md'","git ls-tree HEAD:README.md",
    "sed -n '1p' README.md","wc README.md","rg abc README.md","head README.md","ls README.md"],
})) test(`V1: no alternate grants for ${key}`, async t => {
  for (const changed of [false,true]) {
    const load = fixture(t,changed ? {shell({patterns}) {
      if (key==="gitReview") patterns.gitReview.source = patterns.gitReview.source.replace("status|","").replace("ls-files|","")
      else if (key==="sedRead") patterns.sedRead.source = "^NEVER()()$"
      else patterns[key].source = key==="protectedPath" ? "^README" : "^NEVER$"
    }} : {})
    const {needsApproval,inspectionCommand} = await load("permissions")
    for (const cmd of commands) {
      assert.equal(needsApproval(policy,"reviewer",cmd,repo,true),changed,cmd)
      if (key==="date") assert.equal(needsApproval(policy,"build",cmd,repo,false),changed,cmd)
      if (changed) assert.equal(inspectionCommand(cmd,repo),false,cmd)
    }
    assert.equal(needsApproval(policy,"reviewer","git rev-parse HEAD",repo,true),false)
    if (!changed) for (const cmd of ["git log -S","rg -g abc","grep -g '*.ts' abc",
      "git ls-tree --format HEAD:docs/README.md ../outside","cat .env","git show HEAD:.env"])
      assert.equal(needsApproval(policy,"reviewer",cmd,repo,true),true,cmd)
  }
})

test("V1: diagnostic variants of rev-parse require gitGeneric", async t => {
  for (const removed of [false,true]) {
    const load = fixture(t,removed ? {shell(p){p.patterns.gitGeneric.source="^never$"}} : {})
    const {needsApproval} = await load("permissions")
    for (const cmd of ["git rev-parse --git-dir","git rev-parse 'HEAD^{tree}'"])
      assert.equal(needsApproval(policy,"reviewer",cmd,repo,true),removed,cmd)
  }
})

test("V1: daytime rg respects protected operands, including quoted paths", async t => {
  for (const changed of [false,true]) {
    const load = fixture(t,changed ? {shell(p){p.patterns.protectedPath.source="^README"}} : {})
    const {needsApproval} = await load("permissions")
    for (const path of ["README.md","'README.md'",'"README.md"'])
      assert.equal(needsApproval(policy,"build",`rg abc ${path}`,repo,false),changed,path)
    assert.equal(needsApproval(policy,"build","rg abc src",repo,false),false)
  }
})

test("V1: daytime rg cannot hide protected paths or options in shell fragments", async t => {
  const {needsApproval} = await fixture(t)("permissions")
  const ask = cmd => needsApproval(policy,"build",cmd,repo,false)
  for (const arg of [".git/config",".g'it'/config",'.g"it"/config',".g''it/config",
    "'.g'it/config","'.g''it/config'",".g'it/config'","dir/.e'nv'.local",
    'dir/."ss"h/id_rsa',".a''ws/credentials",String.raw`.g\it/config`,
    String.raw`".g\it/config"`,".g\\\nit/config","--pr'e' sh","'-L'"])
    assert.equal(ask(`rg abc ${arg}`),true,arg)
  for (const cmd of ["rg abc 'src/a b'","rg abc \"src/a b\"","rg 'a|b' src -g '*.ts'",
    "rg  abc\tREADME.md","rg 'a\\sb' src"])
    assert.equal(ask(cmd),false,cmd)
})

test("V1: metadata and log exceptions respect configured paths", async t => {
  const root = mkdtempSync(join(tmpdir(),"legacy-logs-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync("git",["init","-q",root])
  const logs = join(root,".local/share/opencode/log")
  mkdirSync(logs,{recursive:true})
  writeFileSync(join(logs,"app.log"),"")
  const home = process.env.HOME
  t.after(()=>{ if (home===undefined) delete process.env.HOME; else process.env.HOME=home })
  process.env.HOME=root
  for (const change of ["default","protected","logs"]) {
    const load = fixture(t,{shell({patterns}){
      if (change==="protected") patterns.protectedPath.source="opencode|node_modules"
      if (change==="logs") patterns.logRead.source=patterns.logMetadata.source="^never$"
    }})
    const {needsApproval} = await load("permissions")
    assert.equal(needsApproval(policy,"build","ls -d node_modules",root,true),change==="protected")
    assert.equal(needsApproval(policy,"build","ls -lh ~/.local/share/opencode",root,true),change!=="default")
    assert.equal(needsApproval(policy,"build","rg abc ~/.local/share/opencode/log/app.log",root,true),change!=="default")
  }
})

for (const flag of ["-C","-c"]) test(`V1: removing git ${flag} also closes wrapped evaluation`, async t => {
  for (const removed of [false,true]) {
    const load = fixture(t,removed ? {policy(p){p.inspection=p.inspection.filter(x=>x!==`git ${flag} *`)}} : {})
    const {roleRules} = await load("permissions")
    const {createPermissionHooks} = await load("permission-hooks")
    const {shellRule} = await load("policy")
    const permissions = roleRules(policy,"reviewer",repo)
    const hooks = createPermissionHooks({agent:{get:async()=>({data:{permissions}})}}, {
      root:repo, main:repo, pluginRoot:repo, permissions:policy, invalidPolicy:()=>false,
      nightMode:()=>false, compiledPermissions:()=>false, logEvent:()=>{},sessionAgent:()=>"reviewer",
    })
    for (const arg of flag==="-C"?[".",repo]:["color.ui=false"]) {
      const command = `git ${flag} ${arg} status --short`
      const sessionID = "fixture", source = {id:arg,messageID:"msg"}
      await hooks.before({sessionID,...source,tool:"shell",input:{command}})
      const event = {sessionID,source,action:"shell",resources:[command],effect:"allow"}
      await hooks.evaluate(event)
      assert.equal(event.effect,removed?"ask":"allow",command)
      assert.equal(shellRule(command,permissions)?.effect,removed?"ask":"allow",command)
    }
  }
})

test("V1: malformed grants do not fall back to defaults", async t => {
  await assert.rejects(fixture(t,{shell:p=>{delete p.patterns.gitGeneric}})("permissions"),/gitGeneric/)
  await assert.rejects(fixture(t,{shell:p=>{p.patterns.uv.source="["}})("permissions"),/patterns\/uv/)
  await assert.rejects(fixture(t,{shell:p=>{p.patterns.lsRemote.source="^git ls-remote$"}})("permissions"),/captures/)
  await assert.rejects(fixture(t,{policy:p=>{delete p.access.publication}})("permissions"),/publication/)
  await assert.rejects(fixture(t,{policy:p=>{p.owner="reviewer"}})("permissions"),/inconsistent/)
  await assert.rejects(fixture(t,{routine:p=>p.common.push(p.writes[0])})("routine-shell"),/conflicting/)
})

const denies = () => ["sample.txt","private/*.md"].map(resource => ({action:"edit",resource,effect:"deny"}))
const scoped = {policy(p) { p.readerRules = denies() }}

for (const [mode, rules, writer] of [
  ["edit allow", [{action:"edit", resource:"*", effect:"allow"}], true],
  ["scoped deny", denies(), true],
  ["wildcard deny", [{action:"*", resource:"*", effect:"deny"}], false],
]) test(`V1: isolation and child gate agree for ${mode}`, async t => {
  const load = fixture(t, {policy(p) { p.readerRules = rules }})
  const {select} = await load("routing")
  const {readerDenied} = await load("permissions")
  assert.equal(readerDenied("reviewer", "edit", ["public.md"]), !writer)
  assert.equal(select({kind:"review", risk:[]}).writer, writer)
  const {shouldGateSession} = await load("gate")
  assert.equal(shouldGateSession({parentID:"root", agent:"reviewer"}), writer)
  assert.equal(shouldGateSession({parentID:"root", agent:"build"}), true)
  assert.equal(shouldGateSession({agent:"reviewer"}), true)
})

test("V1: scoped reader denies apply to any matching resource, not unrelated files", async t => {
  const load = fixture(t,scoped)
  const {createPermissionHooks} = await load("permission-hooks")
  const {roleRules} = await load("permissions")
  assert.equal(roleRules(policy,"reviewer",repo).at(-2).resource,"sample.txt")
  for (const night of [false,true]) {
    const hooks = createPermissionHooks({}, {
      root:tmpdir(), main:tmpdir(), pluginRoot:repo, permissions:policy, invalidPolicy:()=>false,
      nightMode:()=>night, compiledPermissions:()=>false, logEvent:()=>{}, noteMorning:()=>{},
    })
    const evaluate = async (...resources) => {
      const event = {action:"edit",agent:"reviewer",resources,effect:"allow"}
      await hooks.evaluate(event)
      return event.effect
    }
    assert.equal(await evaluate("sample.txt"),"deny")
    assert.equal(await evaluate("public.md","private/a.md"),"deny")
    if (!night) assert.equal(await evaluate("public.md"),"allow")
  }
})

test("V1: Location requires scoped denies before and after the move", async t => {
  const load = fixture(t,scoped)
  const {prepareLocation} = await load("location-policy")
  const root = mkdtempSync(join(tmpdir(),"scoped-location-"))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync("git",["init","-q",root])
  mkdirSync(join(root,".opencode"))
  writeFileSync(join(root,".opencode/permissions.json"),'{"version":1}')
  const role = {id:"reviewer",mode:"subagent",permissions:[]}
  const location = {directory:root,project:{id:"p",canonical:root}}
  const data = {config:[],location,agent:{location,data:[role]},
    plugin:{location,data:[{id:"muagba.base",source:{version:"sha"},state:{status:"active"}}]}}
  const prepare = () => prepareLocation({location},root,root,"reviewer",async key=>data[key])
  await assert.rejects(prepare(),/Missing edit deny/)
  role.permissions = denies()
  const verify = await prepare()
  role.permissions.push({action:"edit",resource:"public.md",effect:"allow"})
  await prepare()
  role.permissions.push({action:"edit",resource:"private/key.md",effect:"allow"})
  await assert.rejects(verify({},"boss"),/Missing edit deny/)
  await assert.rejects(prepare(),/Missing edit deny/)
})

test("V1: argument parsers cannot grant removed inspection entries", async t => {
  const removed = ["git status *","git diff *","git grep *","date *","free *","gh run watch *","rg *","opencode *"]
  const load = fixture(t,{policy(p) { p.inspection = p.inspection.filter(item=>!removed.includes(item)) }})
  const {inspectionCommand,roleRules,needsApproval} = await load("permissions")
  const grants = roleRules(policy,"reviewer",repo)
  assert.ok(!grants.some(rule => removed.includes(rule.resource)))
  for (const cmd of ["git status","git diff --stat","git -C . status","git -c color.ui=false status",
    "git grep hello","date -Is","free -h","gh run watch 42","rg hello","opencode --version"]) {
    assert.equal(inspectionCommand(cmd,repo),false,cmd)
    assert.equal(needsApproval(policy,"reviewer",cmd,repo,true),true,cmd)
  }
  assert.equal(inspectionCommand("git log --oneline",repo),true)
  assert.equal(needsApproval(policy,"reviewer","git log --oneline",repo,true),false)
})

test("V1: broad baseShell is not an alternative to a removed inspection grant", async t => {
  const commands = [
    ["docker image inspect *","docker image inspect image --format '{{.Config.User}}'"],
    ["docker image ls *","docker image ls --format '{{.Repository}}:{{.Tag}}' --filter 'reference=repo/*'"],
    ["docker ps *","docker ps --format '{{.Names}}'"],
    ["sed -n *","sed -n '1p'"], ["head *","head -1"], ["tail *","tail -n 2"],
    ["uv *","uv --version"], ["$checks","python3 --version"], ["$checks","git --version"],
  ]
  for (const removed of [false,true]) {
    const load = fixture(t,{policy(p) {
      if (removed) p.inspection = p.inspection.filter(item=>!commands.some(([entry])=>entry===item))
    }})
    const {needsApproval,inspectionCommand} = await load("permissions")
    const {createPermissionHooks} = await load("permission-hooks")
    const hooks = createPermissionHooks({}, {
      root:tmpdir(), main:tmpdir(), pluginRoot:repo, permissions:policy, invalidPolicy:()=>false,
      nightMode:()=>false, compiledPermissions:()=>false, logEvent:()=>{},
    })
    for (const [,cmd] of commands) {
      if (removed) assert.equal(inspectionCommand(cmd,repo),false,cmd)
      assert.equal(needsApproval(policy,"reviewer",cmd,repo,true),removed,cmd)
      const event = {action:"shell",agent:"reviewer",resources:[cmd],effect:"allow"}
      await hooks.evaluate(event)
      assert.equal(event.effect,removed ? "ask":"allow",cmd)
    }
    for (const cmd of ["docker stats --no-stream","ruff --version","python3 --help","python3 -V"])
      assert.equal(needsApproval(policy,"reviewer",cmd,repo,true),false,cmd)
    const profile = {version:1,profiles:[{roles:["reviewer"],docker:["logs"]}]}
    assert.equal(needsApproval(profile,"reviewer","docker logs app",repo,true),false)
    assert.equal(needsApproval(policy,"reviewer","docker logs app",repo,true),true)
  }
})
