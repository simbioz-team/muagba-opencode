import assert from "node:assert/strict"
import {execFileSync, execFile} from "node:child_process"
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {fileURLToPath} from "node:url"
import {promisify} from "node:util"
import {test} from "node:test"
import {once} from "node:events"
import {createServer} from "node:http"
import {orchestration} from "../../src/orchestration.ts"
import {managed} from "../../src/managed.ts"
import {createPermissionHooks} from "../../tests/fixtures/permission-hooks.ts"
import {recordGateFailure} from "../../src/gate.ts"
import {runtimePaths} from "../../src/shared/runtime-paths.ts"

const scripts = fileURLToPath(new URL("../", import.meta.url))
const exec = promisify(execFile)
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], {encoding: "utf8"}).trim()
function put(file, content) {
  mkdirSync(join(file, ".."), {recursive: true})
  writeFileSync(file, content)
}

test("worktrees share journals, costs and state, not reports or sessions", async (t) => {
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "muagba-runtime-"))
  t.after(() => rmSync(tmp, {recursive: true, force: true}))
  const main = join(tmp, "main")
  const linked = join(tmp, "linked")
  const foreign = join(tmp, "foreign")
  mkdirSync(main)
  mkdirSync(foreign)
  git(main, "init", "-q")
  git(foreign, "init", "-q")

  const invoke = (cwd, sid) => exec("bash", [
    "-c", 'printf "%s" "$1" | bash "$2"', "fixture",
    JSON.stringify({cwd, session_id: sid, hook_event_name: "SubagentStart"}),
    join(scripts, "log-agent.sh"),
  ], {cwd: foreign, env: {...process.env, MUAGBA_PROJECT_DIR: foreign}})
  await invoke(foreign, "unconfigured")
  assert.equal(existsSync(join(foreign, ".opencode")), false, "unconfigured hook is a no-op")

  put(join(main, ".muagba/manifest.json"), "{}")
  put(join(main, ".muagba/.gitignore"), "/runtime/\n/local/\n")
  put(join(main, ".gitignore"), "/.opencode/logs/\n")
  git(main, "add", ".")
  git(main, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "fixture")
  git(main, "worktree", "add", "--detach", linked)
  const oldLog = join(main, ".opencode/logs/agents.jsonl")
  const oldUsage = join(main, ".opencode/logs/usage.jsonl")
  put(oldLog, '{"event":"night_deferred","ts":"2026-12-25"}\n')
  put(oldUsage, '{"id":"legacy"}\n')
  await Promise.all([invoke(main, "main-1"), invoke(linked, "linked-1"), invoke(linked, "linked-2")])
  const journal = join(main, ".muagba/runtime/logs/agents.jsonl")
  assert.deepEqual(readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line).session_id).sort(),
    ["linked-1", "linked-2", "main-1"])
  assert.equal(readFileSync(oldLog, "utf8"), '{"event":"night_deferred","ts":"2026-12-25"}\n')
  const morning = execFileSync("python3", [join(scripts, "night_report.py"), linked], {encoding: "utf8"})
  assert.match(morning, /Отложенных действий в журнале: 1/)

  put(join(foreign, ".opencode/protected-paths.txt"), "secret.txt\n")
  mkdirSync(join(foreign, ".opencode/logs"))
  await assert.rejects(exec("bash", [
    "-c", 'printf "%s" "$1" | bash "$2"', "fixture",
    JSON.stringify({cwd: linked, tool_input: {file_path: join(foreign, "secret.txt")}}),
    join(scripts, "protect-paths.sh"),
  ], {cwd: linked, env: {...process.env, MUAGBA_PROJECT_DIR: main}}), {code: 2})
  assert.match(readFileSync(join(foreign, ".opencode/logs/agents.jsonl"), "utf8"), /write-protected/)
  assert.doesNotMatch(readFileSync(journal, "utf8"), /write-protected/)

  const rootEngine = orchestration(join(main, ".opencode"), runtimePaths(main))
  const workerEngine = orchestration(join(linked, ".opencode"), runtimePaths(linked))
  const launcher = `
    import {orchestration} from ${JSON.stringify(new URL("../../src/orchestration.ts", import.meta.url))}
    import {runtimePaths} from ${JSON.stringify(new URL("../../src/shared/runtime-paths.ts", import.meta.url))}
    const engine = orchestration(".opencode", runtimePaths(process.cwd()))
    const id = engine.reserveDirect(1)
    if (process.argv[1]) engine.bindDirect(id, process.argv[1])
  `
  execFileSync(process.execPath, ["--input-type=module","-e",launcher], {cwd:linked})
  const live = rootEngine.reserveDirect(1) // dead launcher, no prompt
  assert.throws(() => workerEngine.reserveDirect(1), /limit/)
  workerEngine.releaseDirect(live)
  execFileSync(process.execPath, ["--input-type=module","-e",launcher,"background"], {cwd:linked})
  assert.throws(() => rootEngine.reserveDirect(1), /limit/)
  assert.equal(rootEngine.directWorkers()[0].sessionID, "background")
  rootEngine.releaseDirect(rootEngine.directWorkers()[0].id)
  const scope = {task: "T", assignment: "A", run: "R"}
  workerEngine.control(scope, "linked-1", "plan", {
    steps: [{id: "review", title: "review", kind: "review", risk: []}],
  })
  rootEngine.collect({id: "cost", type: "session.usage.recorded", created: 1,
    data: {sessionID: "linked-1", tokens: {input: 1, output: 2, reasoning: 0, cache: {read: 0, write: 0}}}})
  assert.equal(rootEngine.snapshot().runs[0].coordinator, "linked-1")
  assert.deepEqual(workerEngine.snapshot().usage.map(row => row.id).sort(), ["cost", "legacy"])
  assert.match(readFileSync(join(main, ".muagba/runtime/usage/usage.jsonl"), "utf8"), /cost/)
  assert.equal(readFileSync(oldUsage, "utf8"), '{"id":"legacy"}\n')
  const personal = runtimePaths(linked).localSettings
  assert.equal(personal, join(main, ".muagba/local"))
  put(join(personal, "personal.yaml"), "fixture: true\n")
  assert.equal(readFileSync(join(runtimePaths(main).localSettings, "personal.yaml"), "utf8"), "fixture: true\n")
  assert.equal(existsSync(join(linked, ".muagba/local")), false)

  const lock = runtimePaths(main).execution + ".lock"
  put(lock, "fixture-writer")
  assert.throws(() => workerEngine.control(scope, "linked-1", "pause", {}), {code: "EEXIST"})
  assert.equal(rootEngine.snapshot().runs[0].paused, false)
  assert.equal(readFileSync(lock, "utf8"), "fixture-writer")
  unlinkSync(lock)

  const report = recordGateFailure(linked, {code: 1, output: "failed in linked"})
  assert.ok(report.logPath.startsWith(join(linked, ".muagba/runtime/checks", git(linked, "rev-parse", "HEAD")) + "/"))
  assert.equal(existsSync(join(main, ".muagba/runtime/checks")), false)

  const sid = "same-test-id"
  const transcript = join(tmp, "transcript.jsonl")
  put(transcript, '{"message":{"content":[]}}\n')
  for (const [tree, count] of [[main, 1], [linked, 2]]) {
    put(join(tree, ".muagba/runtime/sessions", sid, "progress.json"),
      JSON.stringify({done: count, busy: 0, left: 0, tasks: []}))
    const output = execFileSync("python3", [join(scripts, "task_status.py"), "--json"], {
      input: JSON.stringify({session_id: sid, cwd: tree, workspace: {project_dir: main}}), encoding: "utf8",
    })
    assert.equal(JSON.parse(output).narta.done, count)
    execFileSync("python3", [join(scripts, "task_status.py"), "--narta-keys"], {
      input: JSON.stringify({session_id: sid, cwd: tree, workspace: {project_dir: main}, transcript_path: transcript}),
    })
    assert.ok(existsSync(join(tree, ".muagba/runtime/sessions", sid, "scan.json")))
  }
  for (const tree of [main, linked]) {
    assert.equal(git(tree, "check-ignore", ".muagba/runtime/checks/a"), ".muagba/runtime/checks/a")
    assert.equal(git(tree, "check-ignore", ".muagba/local/personal.yaml"), ".muagba/local/personal.yaml")
  }
  git(main, "worktree", "remove", linked)
  assert.equal(existsSync(linked), false)
  assert.match(readFileSync(journal, "utf8"), /linked-2/)
  assert.equal(rootEngine.snapshot().runs[0].coordinator, "linked-1")
  assert.deepEqual(rootEngine.snapshot().usage.map(row => row.id).sort(), ["cost", "legacy"])
  assert.equal(workerEngine.control(scope, "linked-1", "pause", {}).paused, true)
  assert.equal(rootEngine.control(scope, "linked-1", "status", {}).paused, true)
  assert.equal(existsSync(linked), false, "an already-running engine must not recreate its deleted worktree")
  assert.equal(existsSync(join(foreign, ".muagba")), false)
})

test("legacy state is read in place; cleanup preserves a worktree with its own history", (t) => {
  const main = mkdtempSync(join(realpathSync(tmpdir()), "muagba-legacy-"))
  t.after(() => rmSync(main, {recursive: true, force: true}))
  const linked = join(main, ".opencode/worktrees/agent-old")
  const scratch = join(main, ".opencode/worktrees/agent-disposable")
  git(main, "init", "-q")
  put(join(main, ".muagba/manifest.json"), "{}")
  put(join(main, ".gitignore"), "/.opencode/\n/.muagba/runtime/\n")
  git(main, "add", ".")
  git(main, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "fixture")
  git(main, "update-ref", "refs/remotes/origin/main", "HEAD")
  git(main, "worktree", "add", "--detach", linked)
  git(main, "worktree", "add", "--detach", scratch)
  const state = join(main, ".opencode/logs/execution.json")
  const oldUsage = join(linked, ".claude/logs/usage.jsonl")
  const oldState = join(linked, ".opencode/logs/execution.json")
  const scope = {task: "T", assignment: "A", run: "from-main"}
  const doc = JSON.stringify({runs: [{...scope, steps: [], coordinator: "boss", paused: false}]})
  put(state, doc)
  put(oldState, JSON.stringify({runs: [{...scope, run: "from-linked", steps: [], coordinator: "worker"}]}))
  put(oldUsage, '{"id":"legacy-linked"}\n')
  const engine = orchestration(join(main, ".opencode"), runtimePaths(main))
  assert.deepEqual(engine.snapshot().runs.map(row => row.run), ["from-main", "from-linked"])
  assert.deepEqual(engine.snapshot().usage.map(row => row.id), ["legacy-linked"])
  assert.equal(engine.control({...scope, run: "from-linked"}, "worker", "status", {}).run, "from-linked")
  assert.throws(() => engine.control(scope, "boss", "pause", {}), /Multiple orchestration stores/)
  assert.equal(readFileSync(state, "utf8"), doc)
  assert.equal(existsSync(join(main, ".muagba/runtime/orchestration")), false)

  // Only test-created trees with fake records are candidates for removal.
  const output = execFileSync("python3", [join(scripts, "worktree_clean.py"), "run", main], {
    env: {...process.env, MUAGBA_WORKTREE_CLEAN_AGE_H: "0"}, encoding: "utf8",
  })
  assert.match(output, /проектная история в дереве/)
  assert.equal(existsSync(scratch), false)
  assert.equal(readFileSync(oldUsage, "utf8"), '{"id":"legacy-linked"}\n')
  assert.ok(existsSync(oldState))
})

test("live engines discover late legacy stores, sharing a lock in the real Git common dir", (t) => {
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "muagba-live-stores-"))
  t.after(() => rmSync(tmp, {recursive: true, force: true}))
  const main = join(tmp, "main")
  const worker = join(tmp, "worker")
  const late = join(tmp, "late")
  const broken = join(tmp, "broken")
  const common = join(tmp, "git-metadata")
  mkdirSync(main)
  git(main, "init", "-q", "--separate-git-dir", common)
  put(join(main, ".muagba/manifest.json"), "{}")
  put(join(main, ".gitignore"), "/.muagba/runtime/\n")
  git(main, "add", ".")
  git(main, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "fixture")
  git(main, "worktree", "add", "--detach", worker)
  const engine = orchestration(join(main, ".opencode"), runtimePaths(main))
  const second = orchestration(join(worker, ".opencode"), runtimePaths(worker))
  const scope = {task: "T", assignment: "A", run: "active"}
  const steps = [{id: "review", title: "review", kind: "review", risk: []}]
  engine.control(scope, "main-sid", "plan", {steps})
  const workerWithoutRouting = managed({location: {project: {id: "fixture"}}}, worker, async () => [])
  assert.ok(workerWithoutRouting, "worker lifecycle remains available without routing when shared state exists")
  assert.equal(workerWithoutRouting.engine.control(scope, "main-sid", "status", {}).run, "active")

  const lock = join(common, "muagba-orchestration.lock")
  put(lock, "other-writer")
  try {
    assert.throws(() => second.control(scope, "main-sid", "pause", {}), {code: "EEXIST"})
    assert.equal(engine.control(scope, "main-sid", "status", {}).paused, false)
    assert.equal(readFileSync(lock, "utf8"), "other-writer")
  } finally {
    unlinkSync(lock)
  }

  git(main, "worktree", "add", "--detach", late)
  git(main, "worktree", "add", "--detach", broken)
  const legacy = {...scope, run: "legacy"}
  const legacyState = join(late, ".opencode/logs/execution.json")
  const badState = join(broken, ".opencode/logs/execution.json")
  put(legacyState, JSON.stringify({runs: [{
    ...legacy, coordinator: "old-sid", steps: [
      {id: "parent", title: "Legacy group", attempts: []},
      {id: "child", title: "Historical title", parent: "parent", attempts: []},
    ],
  }]}))
  put(badState, "{truncated")
  put(join(late, ".opencode/logs/usage.jsonl"), JSON.stringify({
    ...legacy, step: "child", id: "legacy-cost", cost: 0.02,
    input: 5, output: 2, reasoning: 1, read: 0, write: 0,
  }) + "\n")
  put(join(broken, ".opencode/logs/usage.jsonl"), "garbage\n")

  assert.equal(second.control(legacy, "old-sid", "status", {}).run, "legacy")
  assert.deepEqual(engine.snapshot().runs.map(row => row.run), ["active", "legacy"])
  const stats = JSON.parse(engine.stats({}, "detail"))
  const [parent, child] = ["parent", "child"].map(id =>
    stats.groups.find(group => group.dimension === "step" && group.key.at(-1) === id))
  assert.equal(parent.title, "Legacy group")
  assert.equal(parent.recordedUSD, 0.02)
  assert.equal(parent.tokens, 8)
  assert.equal(child.title, "Historical title")
  assert.equal(child.parent, "parent")
  assert.throws(() => engine.control(scope, "main-sid", "pause", {}), /Multiple orchestration stores/)
  assert.equal(second.control(scope, "main-sid", "status", {}).paused, false)
  assert.equal(readFileSync(badState, "utf8"), "{truncated")

  const cyclic = {...scope, run: "cyclic-legacy"}
  const previous = JSON.stringify({runs: [{
    ...cyclic, coordinator: "broken-sid", steps: [
      {id: "a", parent: "b", title: "A", attempts: []},
      {id: "b", parent: "a", title: "B", attempts: []},
    ],
  }]})
  put(badState, previous)
  put(join(broken, ".opencode/logs/usage.jsonl"), JSON.stringify({
    ...cyclic, step: "a", id: "cyclic-cost", cost: 0.01,
    input: 1, output: 1, reasoning: 0, read: 0, write: 0,
  }) + "\n")
  assert.equal(engine.control(cyclic, "broken-sid", "status", {}).run, "cyclic-legacy")
  const isolated = JSON.parse(engine.stats({}, "detail"))
  assert.ok(isolated.warnings.some(warning => warning.run === cyclic.run && warning.issue === "invalid-parent-hierarchy"))
  assert.equal(isolated.groups.find(group => group.dimension === "step" && group.key.at(-1) === "parent").recordedUSD, 0.02)
  assert.equal(isolated.groups.find(group => group.dimension === "step" && group.key.at(-1) === "b"), undefined)
  assert.ok(isolated.calls.some(row => row.id === "cyclic-cost"))
  assert.equal(readFileSync(badState, "utf8"), previous)
})

test("write-once checks a cwd-relative path without touching the protected file", async (t) => {
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "muagba-write-once-"))
  t.after(() => rmSync(tmp, {recursive: true, force: true}))
  const main = join(tmp, "main")
  const worker = join(tmp, "worker")
  mkdirSync(main)
  git(main, "init", "-q")
  put(join(main, ".opencode/protected-paths.txt"), "+sealed/\n")
  put(join(main, "sealed/existing.txt"), "unchanged")
  git(main, "add", ".")
  git(main, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "fixture")
  git(main, "worktree", "add", "--detach", worker)
  const run = (processCwd, file) => exec("bash", [
    "-c", 'printf "%s" "$1" | bash "$2"', "fixture",
    JSON.stringify({cwd: join(worker, "sealed"), tool_input: {file_path: file}}),
    join(scripts, "protect-paths.sh"),
  ], {cwd: processCwd, env: {...process.env, MUAGBA_NO_LOG: "1"}})
  for (const dir of [tmp, main, worker]) {
    await assert.rejects(run(dir, "existing.txt"), {code: 2})
    await run(dir, "new.txt")
  }
  assert.equal(readFileSync(join(worker, "sealed/existing.txt"), "utf8"), "unchanged")
  assert.equal(existsSync(join(worker, "sealed/new.txt")), false)

  const decisions = []
  const hooks = createPermissionHooks({}, {
    root: main, main, pluginRoot: join(scripts, ".."), permissions: undefined, projectMode: false,
    templatePermissions: [], invalidPolicy: () => false, compiledPermissions: () => false,
    nightMode: () => false, sessionAgent: () => "build", noteMorning: () => {},
    logEvent: (event, record) => decisions.push({event, ...record}),
  })
  const sessionID = "permission-fixture"
  const source = {id: "tool-call", messageID: "message"}
  const command = "git -C . status"
  await hooks.before({sessionID, ...source, tool: "shell", input: {command, workdir: worker}})
  // Evaluate the request, never call the shell tool body.
  const request = {sessionID, source, action: "shell", resources: [command], effect: "ask"}
  await hooks.evaluate(request)
  assert.equal(request.effect, "ask")
  assert.deepEqual(decisions, [{event: "permission", session_id: sessionID, action: "shell",
    effect: "ask", role: "build", cwd: worker}])
})

test("two plugin instances reserve one actual gate for the same finished writer", {timeout: 12_000}, async (t) => {
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "muagba-gate-owner-"))
  const main = join(tmp, "main")
  const worker = join(tmp, "worker")
  const subscriber = join(tmp, "subscriber")
  let gateCount = 0
  let pending
  let firstStarted
  const started = new Promise(resolve => { firstStarted = resolve })
  const probe = createServer((_req, res) => {
    if (++gateCount === 1) {
      pending = res
      firstStarted()
    } else res.writeHead(500).end("duplicate gate")
  })
  t.after(() => {
    probe.closeAllConnections()
    probe.close()
    rmSync(tmp, {recursive: true, force: true})
  })
  probe.listen(0, "127.0.0.1")
  await once(probe, "listening")

  mkdirSync(main)
  git(main, "init", "-q")
  put(join(main, ".muagba/manifest.json"), "{}")
  put(join(main, ".gitignore"), "/.muagba/runtime/\n")
  put(join(main, ".opencode/check.sh"), [
    "#!/usr/bin/env bash",
    `node -e 'fetch("http://127.0.0.1:${probe.address().port}/").then(r => { process.exitCode = r.ok ? 0 : 1 })'`,
    "",
  ].join("\n"))
  git(main, "add", ".")
  git(main, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "base")
  const base = git(main, "rev-parse", "HEAD")
  git(main, "worktree", "add", "-b", "fixture-writer", worker)
  git(main, "worktree", "add", "--detach", subscriber)
  git(worker, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "worker result", "--allow-empty")
  const engine = orchestration(join(main, ".opencode"), runtimePaths(main))
  const scope = {task: "T", assignment: "A", run: "one-gate"}
  const step = {id: "writer", title: "writer", kind: "implementation", risk: [], resources: ["src"]}
  const model = {providerID: "p", id: "cheap", capabilities: {tools: true}, variants: [{id: "low"}], limit: {context: 8000}}
  const routing = {version: 1, profiles: {standard: {normal: ["p/cheap#low"]}}}
  const sessionID = "worker-session"
  engine.control(scope, "coordinator", "plan", {steps: [step]})
  const {attempt} = engine.reserve(scope, "coordinator", step.id, routing, [model])
  engine.patch(scope, "coordinator", step.id, attempt.number, {
    status: "running", sessionID, directory: worker, branch: "fixture-writer", base,
  })
  const info = {
    projectID: "fixture", agent: attempt.route.agent, model: attempt.route.model, location: {directory: worker},
  }
  const ctx = {location: {project: {id: "fixture"}}}
  const first = managed(ctx, main, async () => []).complete(sessionID, info)
  const managedURL = new URL("../../src/managed.ts", import.meta.url).href
  let second
  try {
    // No tool body is involved: both instances receive the same successful-session event.
    await Promise.race([started, first.then(() => assert.fail("verification never started"))])
    assert.equal(engine.control(scope, "coordinator", "pause", {}).paused, true, "gate does not hold the state lock")
    assert.equal(engine.rememberGateResult(sessionID, "not-the-owner", {status: "blocked", gate: "unexpected"}), false)
    assert.throws(() => engine.recoverGate(scope, "coordinator", sessionID), /Stale coordinator/)
    const paused = engine.control(scope,"coordinator","status",{})
    assert.equal(engine.recoverGate(paused, "coordinator", sessionID), false, "live reservation is not stolen")
    engine.finish(sessionID, "failed", "late event")
    assert.equal(engine.worker(sessionID).attempt.status, "running")
    second = await exec(process.execPath, ["--input-type=module", "-e", `
      import {managed} from ${JSON.stringify(managedURL)};
      const instance = managed(JSON.parse(process.argv[2]), process.cwd(), async () => []);
      if (!await instance.complete(process.argv[1], JSON.parse(process.argv[3]))) process.exitCode = 1;
    `, sessionID, JSON.stringify(ctx), JSON.stringify(info)], {cwd: subscriber, timeout: 5000})
    assert.equal(second.stderr, "")
  } finally {
    pending?.end("passed")
    await first
  }
  assert.equal(gateCount, 1)
  assert.equal(engine.worker(sessionID).attempt.status, "checking")
  assert.equal(engine.worker(sessionID).attempt.gate, "pass")

  const interrupted = {...scope, assignment: "B", run: "interrupted-gate"}
  const owner = "recovery-coordinator"
  engine.control(interrupted, owner, "plan", {steps: [step]})
  const start = (sessionID) => {
    const {attempt} = engine.reserve(interrupted, owner, step.id, routing, [model])
    engine.patch(interrupted, owner, step.id, attempt.number, {
      status: "running", sessionID, directory: worker, branch: "fixture-writer", base,
    })
    return attempt.number
  }
  const abandoned = "abandoned-worker"
  assert.equal(start(abandoned), 1)
  await exec(process.execPath, ["--input-type=module", "-e", `
    import {managed} from ${JSON.stringify(managedURL)};
    const instance = managed(JSON.parse(process.argv[2]), process.cwd(), async () => []);
    if (!instance.engine.reserveGate(process.argv[1])) process.exitCode = 1;
  `, abandoned, JSON.stringify(ctx)], {cwd: subscriber, timeout: 5000})
  assert.equal(engine.worker(abandoned).attempt.status, "running")
  let lookupError = new Error("temporary transport")
  const reloaded = managed({...ctx, session: {get: async () => { throw lookupError }}}, main, async () => [])
  let control
  reloaded.register({add: tool => { if (tool.name === "muagba_run") control = tool.execute }})
  const resume = () => control({...interrupted, action: "resume"}, {sessionID: owner})
  await resume()
  assert.equal(engine.worker(abandoned).attempt.status, "failed")
  assert.equal(engine.worker(abandoned).attempt.reason, "gate-interrupted")
  assert.equal(gateCount, 1, "an uncertain old attempt is not silently checked again")
  engine.control(interrupted, owner, "rework", {
    step: step.id, attempt: 1, evidence: "confirmed interrupted reservation", reason: "infrastructure",
  })
  const disappeared = "missing-worker"
  assert.equal(start(disappeared), 2)
  await assert.rejects(resume, /temporary transport/)
  assert.equal(engine.worker(disappeared).attempt.status, "running")
  lookupError = Object.assign(new Error("Session not found"), {_tag: "NotFoundError"})
  await resume()
  assert.equal(engine.worker(disappeared).attempt.status, "failed")
  assert.equal(engine.worker(disappeared).attempt.gate, "session-missing")
  assert.equal(gateCount, 1)
})
