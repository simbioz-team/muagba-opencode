import assert from "node:assert/strict"
import {execFileSync, execFile, spawn} from "node:child_process"
import {once} from "node:events"
import fs from "node:fs"
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs"
import {createServer} from "node:http"
import {tmpdir} from "node:os"
import {dirname, join} from "node:path"
import {test} from "node:test"
import {syncBuiltinESMExports} from "node:module"
import {setTimeout as delay} from "node:timers/promises"
import {promisify} from "node:util"
import {managed} from "../../src/managed.ts"
import {orchestration} from "../../src/orchestration.ts"
import {runtimePaths} from "../../src/shared/runtime-paths.ts"
import {runGate} from "../../src/gate.ts"

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], {encoding: "utf8"}).trim()
const scope = {task: "T", assignment: "A", run: "gate-recovery"}
const coordinator = "coordinator"
const step = {id: "writer", title: "fixture writer", kind: "implementation", risk: [], resources: ["src"]}
const policy = {version: 1, profiles: {standard: {normal: ["p/cheap#low"]}}}
const catalog = [{providerID: "p", id: "cheap", capabilities: {tools: true}, variants: [{id: "low"}], limit: {context: 8000}}]
const ctx = {location: {project: {id: "fixture"}}}
const orchestratorURL = new URL("../../src/orchestration.ts", import.meta.url).href
const pathsURL = new URL("../../src/shared/runtime-paths.ts", import.meta.url).href
const managedURL = new URL("../../src/managed.ts", import.meta.url).href

function put(file, content) {
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file, content)
}

async function fixture(t, gate, session) {
  const tmp = mkdtempSync(join(tmpdir(), "muagba-gate-recovery-"))
  const root = join(tmp, "main")
  const worker = join(tmp, "worker")
  const server = createServer(gate)
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(tmp, {recursive: true, force: true})
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  mkdirSync(root)
  git(root, "init", "-q")
  put(join(root, ".muagba/manifest.json"), "{}")
  put(join(root, ".gitignore"), "/.muagba/runtime/\n")
  put(join(root, ".opencode/check.sh"), [
    "#!/usr/bin/env bash",
    `node -e 'fetch("http://127.0.0.1:${server.address().port}/").then(async r => { await r.text(); process.exitCode = r.ok ? 0 : 1 })'`,
    "",
  ].join("\n"))
  git(root, "add", ".")
  git(root, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "base")
  const base = git(root, "rev-parse", "HEAD")
  git(root, "worktree", "add", "-b", "fixture-writer", worker)
  git(worker, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-qm", "result")
  const locations = runtimePaths(root)
  const engine = orchestration(join(root, ".opencode"), locations)
  engine.control(scope, coordinator, "plan", {steps: [step]})
  const start = sessionID => {
    const {attempt} = engine.reserve(scope, coordinator, step.id, policy, catalog)
    engine.patch(scope, coordinator, step.id, attempt.number, {
      status: "running", sessionID, directory: worker, branch: "fixture-writer", base,
    })
    return {projectID: "fixture", agent: attempt.route.agent, model: attempt.route.model, location: {directory: worker}}
  }
  const plugin = managed({...ctx, session}, root, async () => [])
  let command
  plugin.register({add: tool => { if (tool.name === "muagba_run") command = tool.execute }})
  return {
    root, worker, engine, locations, plugin, start,
    resume: () => command({...scope, action: "resume"}, {sessionID: coordinator}),
  }
}

test("a stopped standalone writer releases its slot only after idle without running a gate", async t => {
  let calls = 0
  let latest
  const f = await fixture(t, (_, res) => { calls++; res.end() }, {get:async()=>latest})
  const id = "standalone"
  const info = {...f.start(id), id, outcome:"succeeded"}
  const {epoch} = f.engine.control(scope, coordinator, "stop", {})
  await f.plugin.complete(id, {...info, time:{busy:3,idle:2}})
  assert.equal(f.engine.worker(id).attempt.status, "running")
  const engine = f.plugin.engine
  const locked = () => {
    latest = {...info,time:{busy:3,idle:2}}
    throw Object.assign(new Error("locked"), {code:"EEXIST",path:"execution.lock"})
  }
  for (const method of ["reserveGate","finish"]) {
    const original = engine[method]
    latest = {...info,time:{busy:1,idle:2}}
    engine[method] = () => {
      engine[method] = original
      locked()
    }
    await f.plugin.complete(id, latest)
    assert.equal(latest.time.busy,3)
    assert.equal(f.engine.worker(id).attempt.status,"running")
    assert.throws(()=>f.engine.control({...scope,epoch},coordinator,"close",{evidence:"busy"}),/active/)
  }
  latest = {...info,time:{busy:3,idle:4}}
  await f.plugin.complete(id, latest)
  assert.equal(f.engine.worker(id).attempt.status, "blocked")
  assert.equal(calls, 0)
  const result = f.engine.control({...scope,epoch}, coordinator, "close", {evidence:"stopped"})
  assert.equal(result.closed, true)
  assert.equal(result.complete, false)
})

async function stoppedWriter(t, f, sessionID) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    import {join} from "node:path";
    const {orchestration} = await import(${JSON.stringify(orchestratorURL)});
    const {runtimePaths} = await import(${JSON.stringify(pathsURL)});
    const engine = orchestration(join(process.cwd(), ".opencode"), runtimePaths(process.cwd()));
    if (process.argv[1] && !engine.reserveGate(process.argv[1])) throw new Error("Fixture claim failed");
    const rename = fs.renameSync;
    fs.renameSync = (draft, target) => {
      if (target.endsWith("/execution.json")) {
        fs.writeSync(1, "before-rename\\n");
        fs.readSync(0, Buffer.alloc(1));
      }
      rename(draft, target);
    };
    syncBuiltinESMExports();
    engine.control(${JSON.stringify(scope)}, ${JSON.stringify(coordinator)}, "pause", {});
  `, sessionID ?? ""], {cwd: f.root, stdio: ["pipe", "pipe", "pipe"]})
  const closed = once(child, "close")
  let stderr = ""
  child.stderr.on("data", chunk => { stderr += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    await closed
  })
  const reachedRename = once(child.stdout, "data").then(([data]) => String(data))
  const observed = await Promise.race([reachedRename, closed.then(() => assert.fail(stderr))])
  assert.match(observed, /before-rename/)
  return {child, closed}
}

test("managed writer without a check cannot advance to checking",async t=>{
  const f = await fixture(t,()=>assert.fail("missing gate must not run"))
  git(f.worker,"rm","-q",".opencode/check.sh")
  git(f.worker,"-c","user.name=test","-c","user.email=t@example.org","commit","-qm","remove script")
  const sessionID="missing-check"
  await f.plugin.complete(sessionID,f.start(sessionID))
  const attempt=f.engine.worker(sessionID).attempt
  assert.equal(attempt.status,"blocked")
  assert.equal(attempt.gate,"no-check")
})

test("managed readiness runs the ready checks even when the turn would pass",async t=>{
  const f = await fixture(t,()=>assert.fail("the old fixture script must not run"))
  put(join(f.worker,".opencode/check.sh"),`if [ "\${1:-}" = --ready ] && [ -z "$MUAGBA_GATE_EVENT" ]; then
    exit 9
  fi
  exit 0
`)
  git(f.worker,"add",".opencode/check.sh")
  git(f.worker,"-c","user.name=test","-c","user.email=t@example.org","commit","-qm","ready check")
  assert.equal((await runGate(f.worker,"SubagentStop",5000)).ok,true)
  const sessionID="ready-fails"
  await f.plugin.complete(sessionID,f.start(sessionID))
  const attempt=f.engine.worker(sessionID).attempt
  assert.equal(attempt.status,"blocked")
  assert.equal(attempt.gateFailure.code,9)
})

test("a successful command cannot advance a worker if an ignored input changes during it",async t=>{
  let release
  const started = new Promise(resolve=>{ release=resolve })
  const f = await fixture(t,(_req,res)=>release(res))
  const exclude = git(f.worker,"rev-parse","--path-format=absolute","--git-path","info/exclude")
  fs.appendFileSync(exclude,"\n.local\n")
  put(join(f.worker,".local"),"first")
  const sessionID="changed-input"
  const completion=f.plugin.complete(sessionID,f.start(sessionID))
  const response=await Promise.race([started,completion.then(()=>assert.fail("gate never started"))])
  put(join(f.worker,".local"),"second")
  response.end("checked")
  await completion
  const attempt=f.engine.worker(sessionID).attempt
  assert.equal(git(f.worker,"status","--porcelain"),"")
  assert.equal(attempt.status,"blocked")
  assert.equal(attempt.gate,"inputs-changed")
})

test("a venv alias and generated Python test caches allow a stable gate result",async t=>{
  const f = await fixture(t,(_req,res)=>{
    put(join(f.worker,".pytest_cache/v/cache/lastfailed"),"{}")
    put(join(f.worker,"__pycache__/example.pyc"),"generated")
    res.end("checked")
  })
  const exclude = git(f.worker,"rev-parse","--path-format=absolute","--git-path","info/exclude")
  fs.appendFileSync(exclude,"\n.venv/\n.pytest_cache/\n__pycache__/\n")
  put(join(f.worker,".venv/lib/installed"),"dependency")
  fs.symlinkSync("lib",join(f.worker,".venv/lib64"))
  const sessionID="python-caches"
  await f.plugin.complete(sessionID,f.start(sessionID))
  const attempt=f.engine.worker(sessionID).attempt
  assert.equal(attempt.status,"checking")
  assert.equal(attempt.gate,"pass")
  put(join(f.worker,".venv/lib/installed"),"changed after check")
  assert.throws(()=>f.engine.control(scope,coordinator,"accept",{
    step:step.id,attempt:attempt.number,evidence:"ready",
  }),/changed since gate/)
})

for (const edit of ["none","after command","restored before publish"]) test(
  `recovery handles inputs ${edit} after lock contention`,
  {timeout: 16_000}, async t => {
  let signalGate
  const gateStarted = new Promise(resolve => { signalGate = resolve })
  let count = 0
  const f = await fixture(t, (_req, res) => {
    count++
    signalGate(res)
  })
  const exclude = git(f.worker,"rev-parse","--path-format=absolute","--git-path","info/exclude")
  fs.appendFileSync(exclude,"\n.local\n")
  put(join(f.worker,".local"),"first")
  const sessionID = "contention-worker"
  const info = f.start(sessionID)
  const completion = f.plugin.complete(sessionID, info).catch(error => error)
  const reply = await gateStarted
  const {child, closed} = await stoppedWriter(t, f)
  assert.ok(existsSync(f.locations.commonLock))
  const lockSince = Date.now()
  if (edit === "restored before publish") git(f.worker,"config","muagba.fixtureInput","different")
  reply.end("checked")
  // Deliberately keep both locks longer than the old retry budget.
  await delay(1900)
  const claimed = f.engine.worker(sessionID).attempt
  assert.equal(claimed.status, "running")
  assert.ok(existsSync(f.locations.commonLock), "the live writer's lock is never taken")
  const receipt = join(dirname(f.locations.commonLock), "muagba-gate-results", `${claimed.gateClaim.id}.json`)
  const facts = JSON.parse(fs.readFileSync(receipt, "utf8"))
  assert.equal(facts.sessionID, sessionID)
  assert.equal(facts.attempt, claimed.number)
  assert.deepEqual(facts.owner, claimed.gateClaim.owner)
  assert.equal(facts.head, git(f.worker, "rev-parse", "HEAD"))
  if (edit === "after command") put(join(f.worker,".local"),"second")
  if (edit === "restored before publish") git(f.worker,"config","--unset","muagba.fixtureInput")
  child.stdin.end("continue")
  assert.deepEqual(await closed, [0, null])
  assert.ok(Date.now() - lockSince >= 1800)
  await completion
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import {managed} from ${JSON.stringify(managedURL)};
    const plugin = managed(${JSON.stringify(ctx)}, process.cwd(), async () => []);
    let command;
    plugin.register({add: tool => { if (tool.name === "muagba_run") command = tool.execute }});
    await command({...${JSON.stringify(scope)}, action: "resume"}, {sessionID: ${JSON.stringify(coordinator)}});
  `], {cwd: f.root, timeout: 5000})
  assert.equal(f.engine.worker(sessionID).attempt.status, edit === "none" ? "checking" : "blocked")
  assert.equal(f.engine.worker(sessionID).attempt.gate, edit === "none" ? "pass" : "inputs-changed")
  assert.equal(existsSync(receipt), false)
  assert.equal(count, 1)
})

test("resume reaps only the fixture writer's locks after SIGKILL before rename", {timeout: 16_000}, async t => {
  let count = 0
  const f = await fixture(t, (_req, res) => { count++; res.end("checked") })
  const sessionID = "killed-worker"
  f.start(sessionID)
  const {child, closed} = await stoppedWriter(t, f, sessionID)
  assert.ok(existsSync(f.locations.commonLock))
  assert.ok(existsSync(f.locations.execution + ".lock"))
  assert.equal(f.engine.worker(sessionID).attempt.status, "running")
  assert.equal(child.kill("SIGKILL"), true)
  assert.deepEqual(await closed, [null, "SIGKILL"])
  assert.equal(f.engine.control(scope, coordinator, "status", {}).paused, false, "the killed transaction was not committed")
  await f.resume()
  assert.equal(existsSync(f.locations.commonLock), false)
  assert.equal(existsSync(f.locations.execution + ".lock"), false)
  assert.equal(f.engine.worker(sessionID).attempt.status, "failed")
  assert.equal(f.engine.worker(sessionID).attempt.reason, "gate-interrupted")
  assert.equal(count, 0)
  f.engine.control(scope, coordinator, "rework", {
    step: step.id, attempt: 1, evidence: "confirmed killed check owner", reason: "infrastructure",
  })
  const retry = "retry-worker"
  await f.plugin.complete(retry, f.start(retry))
  assert.equal(f.engine.worker(retry).attempt.number, 2)
  assert.equal(f.engine.worker(retry).attempt.gate, "pass")
  assert.equal(count, 1)
})

test("the owner retains measured facts if staging temporarily fails", {timeout: 16_000}, async t => {
  let gateCount = 0
  const f = await fixture(t, (_req, res) => { gateCount++; res.end("checked") })
  const sessionID = "temporary-io-worker"
  const info = f.start(sessionID)
  const link = fs.linkSync
  let faults = 0
  fs.linkSync = (from, to) => {
    if (to.includes("/muagba-gate-results/")) {
      faults++
      throw Object.assign(new Error("temporary staging I/O"), {code: "EIO"})
    }
    return link(from, to)
  }
  syncBuiltinESMExports()
  try { await f.plugin.complete(sessionID, info) } finally {
    fs.linkSync = link
    syncBuiltinESMExports()
  }
  assert.ok(faults >= 1)
  assert.equal(gateCount, 1)
  assert.equal(f.engine.worker(sessionID).attempt.gate, "pass")
})
