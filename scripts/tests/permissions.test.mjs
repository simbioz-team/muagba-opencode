import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gitDirectory, projectPython, roleRules, inspectionCommand, checkCommand, mergeRules, needsApproval, nightGrant, shellRecheck, verifyInvocation } from "../../src/permissions.ts"
import {loadProjectPolicy} from "../../src/permissions/project-policy.ts"
const loadPolicy = root => loadProjectPolicy(root).grants
import { shellRule } from "../../src/policy.ts"
import {runGate} from "../../src/gate.ts"

const root = mkdtempSync(join(tmpdir(),"muagba-permissions-"))
try {
  const file = join(root,".opencode/permissions.json")
  mkdirSync(join(root,".opencode"))
  assert.equal(loadPolicy(root),undefined)
  const profile = {roles:["reviewer"],checks:["./.opencode/check.sh"],skills:["docsys-doc-system"],tools:["narta_get_task"]}
  const save = () => writeFileSync(file, JSON.stringify({version:1,profiles:[profile]}))
  save()
  const launcher = join(root,".opencode/check.sh")
  writeFileSync(launcher,"approved")
  const policy = loadPolicy(root)
  writeFileSync(file,JSON.stringify({version:1,profiles:[],auditShellRechecks:"false"}))
  assert.throws(()=>loadPolicy(root),/auditShellRechecks/)
  writeFileSync(file,JSON.stringify({version:1,profiles:[],auditShellRechecks:true}))
  const audit=loadPolicy(root)
  save()
  const notes=[]
  const record=code=>notes.push(code)
  assert.equal(needsApproval(audit,"build","docker exec worker python -c 'print(1)\nprint(2)'",root,false),true)
  assert.equal(shellRecheck(audit,false,"allow","allow","arguments",record),"allow")
  assert.equal(shellRecheck(policy,false,"allow","allow","arguments",record),"ask")
  assert.equal(shellRecheck(audit,true,"allow","allow","arguments",record),"ask")
  assert.equal(shellRecheck(audit,false,"ask","ask","wrapper",record),"ask")
  assert.equal(shellRecheck(audit,false,"allow","ask","wrapper",record),"ask")
  assert.equal(shellRecheck(audit,false,"allow","deny","wrapper",record),"deny")
  assert.deepEqual(notes,["arguments"])
  const buildRules = roleRules(policy,"build",root)
  const reviewRules = roleRules(policy,"reviewer",root)
  const readApi = "gh api --method GET -- repos/team/project/actions/jobs/42/logs"
  for (const command of [readApi,"node --test example.test.mjs","narta-mcp --help","git tag"]) {
    assert.equal(shellRule(command,reviewRules)?.effect,"allow",command)
    assert.equal(needsApproval(policy,"reviewer",command,root,false),false,command)
  }
  for (const command of ["git pull","git pull --ff-only origin develop","install -m 0644 a b",
    "./.opencode/heavy-slot -- docker run --rm image"]) {
    assert.equal(shellRule(command,buildRules)?.effect,"allow",command)
    assert.equal(shellRule(command,reviewRules)?.effect,"ask",command)
    assert.equal(needsApproval(policy,"build",command,root,false),false,command)
    assert.equal(needsApproval(policy,"build",command,root,true),true,command)
  }
  for (const command of ["git push origin feature/example","git tag v1.2.3","gh api -X PATCH repos/team/project/git/refs/heads/main",
    "./.opencode/heavy-slot -- other-command"]) {
    assert.equal(shellRule(command,buildRules)?.effect,"ask",command)
  }
  const askRead = {action:"shell",resource:readApi,effect:"ask"}
  assert.equal(shellRule(readApi,mergeRules(policy,"build",root,[askRead]))?.effect,"ask")
  assert.ok(checkCommand(policy,"reviewer","./.opencode/check.sh",root))
  assert.ok(!checkCommand(policy,"architect","./.opencode/check.sh",root))
  assert.ok(!checkCommand(policy,"reviewer","./.opencode/check.sh --write",root))
  const withArgs = { ...policy,profiles:[{...profile,checkArgs:true}] }
  assert.ok(checkCommand(withArgs,"reviewer","./.opencode/check.sh --part frontend",root))
  assert.ok(!checkCommand(withArgs,"reviewer","./.opencode/check.sh --file=../outside",root))
  assert.ok(!checkCommand(withArgs,"reviewer","./.opencode/check.sh --part test; id",root))
  assert.ok(!checkCommand(withArgs,"architect","./.opencode/check.sh --part frontend",root))
  assert.ok(!checkCommand(policy,"reviewer","./.opencode/check.sh",root,tmpdir()))
  verifyInvocation(policy,"./.opencode/check.sh",root,root)
  assert.throws(() => verifyInvocation(policy,"pwd && ./.opencode/check.sh",root,join(root,"sub")))
  assert.throws(() => verifyInvocation(policy,"cd sub && ./.opencode/check.sh",root,root))
  writeFileSync(launcher,"changed")
  assert.ok(!checkCommand(policy,"reviewer","./.opencode/check.sh",root))
  mkdirSync(join(root,".claude"))
  writeFileSync(launcher,'exec bash .claude/check.sh "$@"')
  const delegated = join(root,".claude/check.sh")
  writeFileSync(delegated,"approved")
  const nested = loadPolicy(root)
  assert.ok(checkCommand(nested,"reviewer","./.opencode/check.sh",root))
  writeFileSync(delegated,"changed")
  assert.ok(!checkCommand(nested,"reviewer","./.opencode/check.sh",root))
  assert.ok(needsApproval(policy,"implementer","npm publish",root,true))
  assert.ok(nightGrant(policy,"reviewer","narta_get_task",["*"],root))
  assert.ok(!nightGrant(policy,"reviewer","narta_update_task",["*"],root))
  assert.ok(!nightGrant(policy,"reviewer","skill",["docsys-doc-system","other"],root))
  const main = join(root,"main")
  const home = process.env.HOME
  try {
    process.env.HOME = root
    const logs = join(root,".local/share/opencode/log")
    mkdirSync(logs,{recursive:true})
    writeFileSync(join(logs,"opencode.log"),"fixture")
    for (const cmd of ["ls -lh ~/.local/share/opencode","rg -l 'permission.replied|permission.reply' ~/.local/share/opencode/log",
        "rg 'permission.replied|permission.reply' ~/.local/share/opencode/log/opencode.log",
        "gh pr checks 768 --watch --interval 45 --fail-fast 2>&1",
        "docker image inspect image --format '{{.Config.WorkingDir}} {{json .Config.Entrypoint}} {{.Config.User}}'"])
      assert.equal(needsApproval(policy,"build",cmd,root,true),false,cmd)
    for (const cmd of ["rg 'x' ~/.local/share/opencode/opencode.db","ls -lh ~/.ssh","docker image inspect image --format '{{.Config.Env}}'"])
      assert.equal(needsApproval(policy,"build",cmd,root,true),true,cmd)
  } finally { process.env.HOME = home }
  const sibling = join(root,"fix-t2534-ege-course")
  mkdirSync(main)
  const git = (...args) => execFileSync("git",["-C",main,"-c","user.name=test","-c","user.email=test@example.org",...args])
  git("init","-q")
  git("remote","add","origin",root)
  for (const cmd of ["git ls-remote origin HEAD","git ls-remote --tags origin 'v*'",
    "git -c color.ui=false status -sb","git -c core.quotepath=false ls-remote --heads origin"])
    assert.ok(inspectionCommand(cmd,main),cmd)
  for (const cmd of ["git -c core.sshCommand=foo ls-remote origin","git -c core.hooksPath=/tmp commit",
    "git ls-remote --upload-pack=foo origin","git ls-remote unknown","git -c color.ui=false reset --hard"])
    assert.ok(!inspectionCommand(cmd,main),cmd)
  git("commit","-qm","fixture","--allow-empty")
  git("worktree","add","-q","-b","fix/T-2534",sibling)
  const unit = "PYTHONPATH=services/api python3 -m unittest pkg.tests.test_graph -q"
  const unitPolicy = {profiles:[{roles:["implementer"],unittestRoots:["services/api"]}]}
  const tests = join(sibling,"services/api/pkg/tests")
  mkdirSync(tests,{recursive:true})
  writeFileSync(join(tests,"test_graph.py"),"")
  symlinkSync(join(tests,"test_graph.py"),join(tests,"test_link.py"))
  assert.ok(projectPython(unitPolicy,"implementer",unit,main,sibling))
  assert.ok(!projectPython(unitPolicy,"reviewer",unit,main,sibling))
  assert.ok(!projectPython(unitPolicy,"implementer",unit,root,sibling))
  for (const bad of [unit+"; id",unit+" -c data",unit.replace("test_graph","test_link"),
    unit.replace("services/api","../api"),unit.replace("-m unittest","-c"),unit.replace("test_graph","missing")])
    assert.ok(!projectPython(unitPolicy,"implementer",bad,main,sibling),bad)
  const inline = "PYTHONPATH=services/api python3 -c 'print(1)'"
  const flagged = unit.replace("python3","REAL_TESTS=1 python3")
  const python = cmd => projectPython(unitPolicy,"implementer",cmd,main,sibling)
  assert.ok(!python(inline) && !python(flagged))
  Object.assign(unitPolicy.profiles[0],{inheritPython:true,unittestFlags:["REAL_TESTS=1"]})
  assert.equal(python(inline),"python3 -c 'print(1)'")
  assert.equal(python("PYTHONDONTWRITEBYTECODE=1 "+inline.replace("python3","python")),"python -c 'print(1)'")
  assert.ok(python(flagged.replace(" -q",".Case.test_method pkg.tests.test_graph.Other -v")))
  const local = flagged.replace("PYTHONPATH=services/api ","")
  assert.ok(projectPython(unitPolicy,"implementer",local,main,join(sibling,"services/api")))
  assert.ok(!python(local))
  const reviewPolicy = {profiles:[{...unitPolicy.profiles[0],roles:["reviewer"]}]}
  const review = cmd => projectPython(reviewPolicy,"reviewer",cmd,main,join(sibling,"services/api"))
  assert.equal(review(local.replace("unittest ","unittest -v ").replace(" -q","")),
    "python3 -m unittest -v pkg.tests.test_graph")
  assert.ok(!review(local.replace("REAL_TESTS","OTHER_TESTS")))
  assert.ok(!review(local.replace("test_graph","test_link")))
  assert.ok(!review("REAL_TESTS=1 python3 -B - <<'PY'\nprint(1)\nPY"))
  assert.ok(!projectPython(reviewPolicy,"reviewer",inline,main,sibling))
  for (const bad of [inline+"; id",inline+" && id",inline+"\\n",inline.replace("python3","sh"),
    inline.replace("python3","REAL_TESTS=1 python3"),flagged.replace("REAL_TESTS","OTHER_TESTS"),
    inline.replace("services/api","/tmp"),unit+" --help",unit.replace(" -q"," test_missing")])
    assert.ok(!python(bad),bad)
  for (const dir of [main,sibling]) {
    mkdirSync(join(dir,".opencode"))
    writeFileSync(join(dir,".opencode/check.sh"),"approved")
  }
  verifyInvocation(withArgs,"./.opencode/check.sh --part frontend",main,sibling)
  assert.ok(checkCommand(withArgs,"reviewer","./.opencode/check.sh",main,sibling))
  writeFileSync(join(sibling,".opencode/check.sh"),"changed")
  assert.throws(() => verifyInvocation(withArgs,"./.opencode/check.sh",main,sibling))
  assert.ok(!checkCommand(withArgs,"reviewer","./.opencode/check.sh",main,sibling))
  const command = "./.opencode/check.sh --event agent_turn_completed --base origin/develop"
  const checkFile = join(sibling,".opencode/check.sh")
  const policyFile = join(main,".opencode/permissions.json")
  const trusted = '#!/bin/sh\n[ "$MUAGBA_GATE_EVENT" = Stop ] && echo verified\n'
  const pin = createHash("sha256").update(trusted).digest("hex")
  const config = {version:1,profiles:[{...profile,checkArgs:true}]}
  writeFileSync(policyFile,JSON.stringify(config))
  rmSync(checkFile)
  writeFileSync(checkFile,trusted,{mode:0o755})
  git("-C",sibling,"add",".opencode/check.sh")
  git("-C",sibling,"commit","-qm","updated check")
  const approved = {...config,worktreeCheckSha256:pin}
  writeFileSync(join(sibling,".opencode/permissions.json"),JSON.stringify(approved))
  assert.throws(()=>verifyInvocation(loadPolicy(main),command,main,sibling))
  writeFileSync(policyFile,JSON.stringify(approved))
  const pinned = loadPolicy(main)
  verifyInvocation(pinned,command,main,sibling)
  assert.ok(checkCommand(pinned,"reviewer",command,main,sibling))
  assert.ok(checkCommand(pinned,"reviewer",command,sibling,sibling))
  const eventResult = await runGate(sibling,"Stop",5000)
  assert.equal(eventResult.code,0)
  assert.equal(eventResult.output,"verified")
  assert.ok(!checkCommand(pinned,"architect",command,main,sibling))
  assert.throws(()=>verifyInvocation(pinned,"cd sub && "+command,main,sibling),/аргументами/)
  const replacement = join(root,"replacement")
  writeFileSync(replacement,trusted)
  rmSync(checkFile)
  symlinkSync(replacement,checkFile)
  assert.throws(()=>verifyInvocation(pinned,command,main,sibling),/эталоном/)
  rmSync(checkFile)
  writeFileSync(checkFile,"changed")
  assert.throws(()=>verifyInvocation(pinned,command,main,sibling))
  assert.ok(!checkCommand(pinned,"reviewer",command,main,sibling))
  git("-C",sibling,"commit","-qam","changed again")
  writeFileSync(checkFile,trusted)
  assert.throws(()=>verifyInvocation(pinned,command,main,sibling))
  writeFileSync(join(main,".opencode/check.sh"),trusted)
  assert.throws(()=>verifyInvocation(pinned,command,main,main))
  writeFileSync(join(main,".opencode/check.sh"),"approved")
  writeFileSync(policyFile,JSON.stringify({...config,worktreeCheckSha256:"*"}))
  assert.throws(()=>loadPolicy(main),/worktreeCheckSha256/)
  writeFileSync(policyFile,JSON.stringify(config))
  writeFileSync(join(sibling,"rung_knowledge.py"),"def example(): pass")
  symlinkSync(join(root,".opencode/check.sh"),join(sibling,"link"))
  const rules = {version:1,profiles:[{roles:["build"],docker:["logs","exec"],chmod:true,readBranches:["fix/T-2534"]}]}
  const ask = (cmd,role="build") => needsApproval(rules,role,cmd,main,true)
  writeFileSync(join(main,"a.py"),"")
  writeFileSync(join(main,"b.py"),"")
  mkdirSync(join(main,"app"))
  writeFileSync(join(main,"app/c.py"),"")
  for (const role of ["build","implementer","implementer-deep","implementer-light","reviewer","reviewer-deep",
    "researcher","researcher-light","architect","acceptance"]) {
    for (const resource of ["ruff *","docker *","uv *","python3 *","sed *","head *","tail *"])
      assert.ok(roleRules(rules,role,main).some(r=>r.action==="shell" && r.resource===resource && r.effect==="allow"))
    for (const night of [true,false]) {
      for (const cmd of ["ruff check a.py","docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' worker ml api",
        "docker image ls --format '{{.Repository}}:{{.Tag}}' --filter 'reference=*ml-llm*'",
        "uv --version","python3 -V","sed -n '3,10p'","head -30","tail -n 50"])
        assert.equal(needsApproval(rules,role,cmd,main,night),false,cmd)
      for (const cmd of ["docker stats --no-stream; id","docker run --privileged image","python3 -c 'import os'",
        "sed -n '1e id'","ruff format ../outside.py","uv run sh"])
        assert.equal(needsApproval(rules,role,cmd,main,night),true,cmd)
    }
  }
  assert.equal(ask("ruff format app/{c,c}.py"),false)
  assert.equal(ask("ruff format app/{c,c}.py","reviewer"),true)
  const explicit = {...rules,profiles:[{roles:["build"],ownerShell:["git -C *","opencode *","git worktree add *"]}]}
  for (const cmd of ["opencode agent new-command","git -C ../other add a.txt","git worktree add ../new HEAD"]) {
    assert.equal(needsApproval(explicit,"build",cmd,main,false),false,cmd)
    assert.equal(needsApproval(explicit,"build",cmd,main,true),true,cmd)
    assert.equal(needsApproval(explicit,"reviewer",cmd,main,false),true,cmd)
  }
  const addTree = "git worktree add -b fix/T-2534-ege-night ../fix-t2534-ege-night origin/develop"
  assert.equal(needsApproval(rules,"build",addTree,main,false),false)
  assert.equal(ask(addTree),true)
  assert.equal(needsApproval(rules,"reviewer",addTree,main,false),true)
  for (const suffix of ["--force ../tree","-B main ../tree","-b main ../tree","../../tree",
    "../fix-t2534-ege-course","../tree --force","../tree; id","/tmp/tree"])
    assert.equal(needsApproval(rules,"build","git worktree add "+suffix,main,false),true,suffix)
  const sed = "sed -n '37,100p' ../fix-t2534-ege-course/rung_knowledge.py"
  for (const cmd of ["rg -n 'map|пачк|batch' ../fix-t2534-ege-course/courses/*views*.py",
      "rg 'a|b' ../tree/{first,second} -g '*.py'", "rg --files --hidden -g '!node_modules' ../tree",
      "rg --type ts -l 'permission.reply' ~/.local/share/opencode/log"])
    assert.equal(needsApproval(rules,"build",cmd,main,false),false,cmd)
  for (const cmd of ["rg --pre sh foo", "rg --hostname-bin=foo bar","rg foo | sh","rg foo >file","rg foo $(id)","rg foo .env"])
    assert.equal(needsApproval(rules,"build",cmd,main,false),true,cmd)
  assert.equal(gitDirectory(rules,"build",main,"git -C ../fix-t2534-ege-course status -sb")?.command,"git status -sb")
  assert.equal(gitDirectory(rules,"reviewer",main,"git -C ../fix-t2534-ege-course status")?.command,"git status")
  assert.equal(gitDirectory(rules,"reviewer-deep",main,"git -C ../fix-t2534-ege-course show a9b10b0e1")?.command,"git show a9b10b0e1")
  assert.equal(gitDirectory(rules,"reviewer",main,"git -C ../fix-t2534-ege-course add rung_knowledge.py"),undefined)
  assert.equal(needsApproval(rules,"build","git add rung_knowledge.py",sibling,false),false)
  for (const bad of ["git add .","git add -A","git add link","git add .env","git add ../outside"])
    assert.equal(needsApproval(rules,"build",bad,sibling,false),true)
  assert.equal(gitDirectory(rules,"build",main,"git -C /etc status"),undefined)
  const neighbor = join(root,"narta")
  mkdirSync(neighbor)
  execFileSync("git",["init","-q",neighbor])
  const listing = "git -C ../narta worktree list --porcelain"
  assert.equal(gitDirectory(rules,"build",main,listing)?.command,"git worktree list --porcelain")
  assert.equal(gitDirectory(rules,"reviewer",main,listing),undefined)
  assert.equal(gitDirectory(rules,"build",main,"git -C ../narta worktree remove target"),undefined)
  assert.equal(gitDirectory(rules,"build",main,"git -C ../narta diff"),undefined)
  for (const cmd of ["status -sb","grep -nE 'acceptance|девять рол' -- README.md src",
    "grep -n 'select(\\|route(' -- src/managed.ts", "grep -n -E 'node .*test' scripts/tests/run.sh",
    "grep -n -i 'задачи экзамена\\|задачи из банка' -- 'specs/*/spec.md'",
    "diff --stat","diff --check","diff sync/history.json","ls-files '*routing*' '*test*.ts'", "tag --list 'v0.5*'"]) {
    assert.equal(gitDirectory(rules,"build",main,"git -C ../narta "+cmd)?.command,"git "+cmd)
    assert.equal(gitDirectory(rules,"reviewer",main,"git -C ../narta "+cmd),undefined)
  }
  for (const cmd of ["grep --open-files-in-pager=sh foo","grep -f /etc/passwd","status --ignored","push origin main"])
    assert.equal(gitDirectory(rules,"build",main,"git -C ../narta "+cmd),undefined)
  for (const cmd of ["opencode agent --help","opencode api get /openapi.json","opencode service status","which opencode bun"])
    assert.equal(needsApproval(rules,"build",cmd,main,false),false,cmd)
  for (const cmd of ["opencode run test","opencode service restart","opencode api post /api/session",
    "opencode api get /api/config","opencode agent --help; id","which --read-alias"])
    assert.equal(needsApproval(rules,"build",cmd,main,false),true,cmd)
  const tmpRules = {...rules,profiles:[{...rules.profiles[0],tmpFiles:true}]}
  const stdin = "docker exec -i app python manage.py shell < "
  const tmpPath = join(root,"example.py")
  writeFileSync(tmpPath,"fixture")
  if (tmpPath.startsWith("/tmp/")) {
    assert.ok(!needsApproval(tmpRules,"build",stdin+tmpPath,main,true))
    assert.ok(!needsApproval(tmpRules,"build","head -1 "+tmpPath,main,true))
    assert.ok(ask(stdin+tmpPath))
    assert.ok(needsApproval(tmpRules,"reviewer",stdin+tmpPath,main,true))
    for (const bad of [join(sibling,"link"),"/tmp/../etc/passwd","/etc/passwd",tmpPath+"; id",tmpPath+" >out"])
      assert.ok(needsApproval(tmpRules,"build",stdin+bad,main,true),bad)
  }
  writeFileSync(join(main,"stream_action.py"),"class PreparedStreamAction: pass")
  assert.equal(ask(`ls -ld .venv ${main}/{.venv,backend/.venv}/bin/python ${sibling}/{.venv,backend/.venv}/bin/python`,"reviewer"),false)
  assert.ok(ask(`ls -ld .venv ${root}/{.venv,backend/.venv}/bin/python`,"reviewer"))
  assert.ok(ask("ls -ld .venv {.venv,../outside}/bin/python","reviewer"))
  assert.ok(!ask("uv run --locked --directory . mypy --show-traceback"))
  assert.ok(ask("uv run --locked --directory . mypy --show-traceback","reviewer"))
  for (const cmd of ["uv python find","printenv UV_PROJECT_ENVIRONMENT",
    "uv run --no-sync --directory . mypy --show-traceback",
    "PYTHONDONTWRITEBYTECODE=1 uv run --directory . --no-sync pytest -p no:cacheprovider stream_action.py",
    "gh run watch 49817349984 --exit-status --interval 90 2>&1","git rev-parse --absolute-git-dir",
    "gh run list --branch develop --limit 1 --json databaseId,headSha,status",
    "uv run --no-sync --directory . python -B -m pytest -p no:cacheprovider --no-cov -q stream_action.py",
    "uv run --no-sync ruff check --no-cache stream_action.py"])
    assert.equal(ask(cmd,"reviewer-deep"),false,cmd)
  for (const cmd of ["uv run --no-sync python -c 'print(1)'","uv run --no-sync pytest -p plugin",
    "gh run watch 123 --exit-status >out","git rev-parse --absolute-git-dir >out",
    "PYTHONDONTWRITEBYTECODE=1 uv run --no-sync python -c 'print(1)'",
    "uv run --no-sync ruff check --fix","printenv","printenv API_TOKEN","printenv PATH SECRET"])
    assert.equal(ask(cmd,"reviewer-deep"),true,cmd)
  for (const cmd of ["sed -n '105,131p;216,237p' stream_action.py","stat -c '%F %U %a %n' stream_action.py",
    "gh run list --commit 73b0041c394ba5610a719f8b508b6e7d75741bef --limit 8","set -o pipefail",
    "git log -3 --format='%h %s' -S 'feedback_prefix' HEAD -- src","docker ps --format '{{.Names}} {{.Image}}'"])
    assert.equal(ask(cmd),false,cmd)
  for (const cmd of ["sed -n '1p;2w out' stream_action.py","stat -c '%n' /etc/passwd","set +o pipefail"])
    assert.equal(ask(cmd),true,cmd)
  mkdirSync(join(sibling,"courses"))
  for (const stage of ["rg 'class PreparedStreamAction' stream_action.py -A42",
    "rg -B 5 'class PreparedStreamAction' stream_action.py", "grep 'class' stream_action.py -C2",
    "rg 'rung.*theory|missing' ../fix-t2534-ege-course/courses -g '*.py'","grep -v tests"])
    assert.equal(ask(stage),false,stage)
  for (const stage of ["rg 'class' stream_action.py --pre sh","rg '--pre=sh' stream_action.py",
    "rg 'class' stream_action.py -A42 /etc/passwd","rg 'class' .env -B3","rg 'class' stream_action.py >out"])
    assert.equal(ask(stage),true,stage)
  for (const stage of [sed,"rg -n 'def .*|new_knowledge_per_rung' ../fix-t2534-ege-course/rung_knowledge.py",
    "date -Is","date -u '+%F %T'","date +%s","tail -n 25","head --lines=14","tail -100",
    "gh run view 49801323469 --log-failed","gh run view --log-failed 123 --attempt 2",
    "gh pr view 768 --json state,mergeCommit","gh pr view --json=number,title,headRefOid",
    "gh run view 123 --json headSha,status,conclusion,event","gh pr list --limit 5 --json number,state",
    "grep -A13 'ERROR: test_ready_item'","grep -B 5 'Traceback'","grep -iC42 'error'",
    "grep --after-context=3 'failure'","cut -c76-290","tail -27",
    "head -n 20 ../fix-t2534-ege-course/rung_knowledge.py","chmod +x ../fix-t2534-ege-course/rung_knowledge.py",
    "chmod 755 .","chmod u+x ../fix-t2534-ege-course",
    "head -14","docker logs --tail 22 s1-t2534-api 2>&1","grep -E 'PATCH|problem type'","cut -c1-170",
    "docker exec s1-t2534-worker celery -A config inspect ping --timeout 3","grep -E 'pong|nodes online|celery@'",
    `docker exec db psql -Atc "select count(*) from t where name!='x';"`,
    "cut -c1-70","git log --first-parent --pretty=oneline -10"]) assert.equal(ask(stage),false,stage)
  for (const stage of ["docker logs x 2>file","docker exec x foo; touch file","docker exec x foo | sh",
    'docker exec db echo "$(id)"','docker exec db echo "arg" >file',
    "gh run view 123 --log-failed -R other/repo","gh run view 123 --log-failed >out",
    "gh pr view 768 --json state,mergeCommit >out","gh pr view 768 --json state,$(id)",
    "gh pr merge 768 --json state,mergeCommit","gh pr view 768 --json state,mergeCommit -R other/repo",
    "grep -A13 'error' /etc/passwd","grep -B1 '-f/etc/passwd'","grep -C2 'error' | sh",
    "date -s tomorrow","date --set=now","date 010101012026","tail -5 /etc/passwd","head -n 3 .env",
    "chmod 777 /tmp","chmod 755 . ../outside","chmod +x ../fix-t2534-ege-course/link",
    "chmod -R 755 .","chmod 644 .git/config","chmod 755 . && touch file",
    "grep -E 'foo' >file","cut -c1-2 $(id)","sed -n '1p' ../fix-t2534-ege-course/link",
    "rg 'x' ../fix-t2534-ege-course/.git","git log --output=bad"]) assert.equal(ask(stage),true,stage)
  assert.ok(ask(sed,"reviewer"))
  assert.ok(ask("docker exec x id","reviewer"))
  assert.ok(ask("chmod +x .","reviewer"))
  for (const command of [
    "git ls-tree -r --name-only 193b32953 -- .opencode/check.sh docs/permissions.md",
    "git ls-tree -rtz --full-tree --abbrev=12 HEAD -- docs",
    "git ls-tree -d --object-only HEAD -- docs",
    "git ls-tree --no-full-tree --long HEAD:docs permissions.md",
    "git ls-tree --format='%(objectname)%x09%(path)' HEAD -- docs/permissions.md",
    'git ls-tree --format "%(objectname) %(path)" HEAD',
  ]) assert.equal(ask(command,"reviewer-deep"),false,command)
  for (const command of [
    "git ls-tree -r --name-only HEAD -- ../outside",
    "git ls-tree -r --name-only HEAD -- .env",
    "git ls-tree --output=out HEAD",
    "git ls-tree --format='%(path)' HEAD >out",
  ]) assert.ok(ask(command,"reviewer-deep"),command)
  git("-C",sibling,"switch","-q","--detach")
  assert.ok(ask(sed))
  const exceptions = [{action:"shell",resource:"*",effect:"ask"},
    {action:"shell",resource:"git status",effect:"allow"}]
  assert.deepEqual(mergeRules(policy,"reviewer",root,exceptions).slice(-2),exceptions)
  const reviewer = roleRules(policy,"reviewer",root)
  assert.ok(reviewer.some(r => r.action === "edit" && r.effect === "deny"))
  assert.ok(reviewer.some(r => r.action === "narta_get_task" && r.effect === "allow"))
  assert.ok(!roleRules(policy,"architect",root).some(r => r.action === "narta_get_task"))
  symlinkSync(tmpdir(),join(root,"outside"))
  writeFileSync(join(root,"test.md"),"test")
  for (const command of ["git status --short", "git -C . diff --stat", "git log --oneline -5",
    "git diff --check d77cec7f9..adafc43bd", "git diff -U0 bb7ee821e^..bb7ee821e -- specs/036-agent-link/spec.md",
    "git status -sb", "git status -bs", "git status -sb --ignored", "git status -sbuall",
    "git status --short --branch", "git status --porcelain=v1 -uno", "git status --short --untracked-files=all",
    "git show b0b02400a:specs/036-agent-link/spec.md", "git show -s --format=%B HEAD",
    "git show -s --format=%H 3a6742d71", "git show --stat --oneline 3a6742d71",
    "git ls-files '*openapi*' '*generated*'", "git ls-tree 193b32953^ backend/app",
    "git diff 193b32953^ 193b32953 --unified=0 -- backend/tests", "git log --format='%h %p %s' --stat -n 4 HEAD",
    "git log -8 --oneline -G 'да, весь список|глоссарий.*после' -- docs/product/glossary.md",
    "git branch --show-current","gh release view v0.4.0","docker compose config --services",
    "sed -n '1,5p' test.md","find . -type f","ls -la","cat test.md"])
    assert.ok(inspectionCommand(command,root),command)
  for (const command of ["git -C outside status","git push","git log --output=x","git diff --ext-diff",
    "git diff A..B -- ../outside", "git show HEAD:../../secret", "git diff HEAD^ --output=out",
    "git show HEAD:.env", "git log --format='%B' | sh", "git diff --no-index /a /b",
    "git branch --list -D","find . -delete","rg --pre=sh","sed -n '1w foo' test.md","sort -o foo",
    "cat .env","cat outside","cat /etc/passwd","ls && touch x","ls $(pwd)","docker compose run db",
    "gh release create v1","git status > file","git status\nid"])
    assert.ok(!inspectionCommand(command,root),command)
  profile.checks = ["./.opencode/heavy-slot -- *"]
  save()
  assert.throws(() => loadPolicy(root),/checks/)
} finally {
  rmSync(root,{recursive:true,force:true})
}
