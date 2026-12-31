import assert from "node:assert/strict"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { parse, stringify } from "yaml"
import * as launch from "../../src/permissions/launch-profile.ts"
import { PLUGIN_ROOT } from "../../src/config.ts"
import { createPermissionHooks } from "../../tests/fixtures/permission-hooks.ts"
import { fileOperations, parseProjectPermissions, projectEffect, protectedPaths,
  scopedPath, userFileInstruction } from "../../src/project-permissions.ts"
import { registerProjectPermissions } from "../../src/project-permission-hooks.ts"
import { createMonitor as permissionMonitor } from "../../src/permissions/monitor.ts"
import { policyForLaunch as launchPolicy } from "../../src/permissions/decision.ts"

const policy = parseProjectPermissions({
  version: 2,
  allow: ["git push *", "git ls-tree *", "fixture_lookup"],
  deny: ["git push origin develop", "git push origin release-preview"],
  ask: ["git push origin release-*"],
})

test("the highest matching effect wins regardless of pattern specificity or pin order", () => {
  assert.equal(projectEffect(policy, "shell", "git push -u origin fix/example"), "allow")
  assert.equal(projectEffect(policy, "shell", "git push origin develop"), "deny")
  assert.equal(projectEffect(policy, "shell", "git push origin release-preview"), "deny")
  assert.equal(projectEffect(policy, "shell", "git push origin release-candidate"), "ask")
  assert.equal(projectEffect(policy, "shell", "git ls-tree -r --full-tree --format='%(path)' HEAD"), "allow")
  assert.equal(projectEffect(policy, "fixture_lookup"), "allow")
  assert.equal(projectEffect(policy, "fixture_update"), "ask")
  assert.equal(parseProjectPermissions({ version: 1 }), undefined)
  assert.throws(() => parseProjectPermissions({ version: 2, allow: "*", ask: [], deny: [] }), /allow/)
})

function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "muagba-project-permissions-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, "assigned")
  const other = join(tmp, "neighbor")
  mkdirSync(join(root, ".opencode"), { recursive: true })
  mkdirSync(other)
  writeFileSync(join(root, ".opencode/protected_path.json"), JSON.stringify(["protected.md"]))
  writeFileSync(join(root, "protected.md"), "original")
  writeFileSync(join(other, "marker"), "outside")
  symlinkSync(other, join(root, "link"))
  return { root, other }
}

test("launch profiles coexist; child sessions inherit the root mode, not their metadata or marker", async t => {
  const { root } = fixture(t)
  const directory = join(root, ".muagba/permissions")
  const closed = join(root, "closed")
  mkdirSync(directory, {recursive:true})
  mkdirSync(closed)
  writeFileSync(join(directory, "day.yaml"), `version: 1\nrules: [{action: "fixture_write", resource: "*", effect: ask}]\n`)
  writeFileSync(join(directory, "night.yaml"), `version: 1\nrules: [{action: "fixture_write", resource: "*", effect: deny}]\n`)
  const lookup = async id => ({
    child: {parentID:"night-root", metadata: {muagbaMode:"day"}},
    "night-root": {},
    "other-night": {},
    loop: {parentID:"loop"},
  })[id]
  const day = launch.createLaunchProfiles(root, "day", closed, lookup)
  const night = launch.createLaunchProfiles(root, "night", closed, lookup)
  writeFileSync(join(closed, "child.json"), "{}")
  const [dayMode, nightMode] = await Promise.all([day.isNight("night-root"), night.isNight("child")])
  assert.equal(dayMode, false)
  assert.equal(nightMode, true)
  assert.equal(day.restriction("fixture_write", ["*"]).effect, "ask")
  assert.equal(night.restriction("fixture_write", ["*"]).effect, "deny")
  assert.equal(night.restriction("fixture_read", ["*"]), undefined)
  writeFileSync(join(closed, "night-root.json"), "{}")
  assert.equal(await night.isNight("child"), false)
  assert.equal(night.restriction("fixture_write", ["*"]).effect, "deny")
  assert.equal(await night.isNight("other-night"), true)
  assert.equal(await night.isNight("missing"), true)
  assert.equal(await night.isNight("loop"), true)
  assert.equal(readFileSync(join(directory, "day.yaml"), "utf8").includes("effect: ask"), true)
})

test("launch profiles can restrict but never admit an action denied by the project", async t => {
  const { root } = fixture(t)
  const dir = join(root, ".muagba/permissions")
  mkdirSync(dir, {recursive:true})
  writeFileSync(join(dir, "night.yaml"), `version: 1\nrules: [{action: "fixture_lookup", resource: "*", effect: ask}]\n`)
  writeFileSync(join(dir, "day.yaml"), `version: 1\nrules: [{action: "fixture_lookup", resource: "*", effect: allow}]\n`)
  const modes = launch.createLaunchProfiles(root, "night", join(root, "closed"), async () => ({}))
  const invalid = launch.createLaunchProfiles(root, "day", join(root, "closed"), async () => ({}))
  assert.equal(invalid.restriction("fixture_lookup", ["*"]).effect, "deny")
  assert.match(invalid.restriction("fixture_lookup", ["*"]).source, /day\.yaml/)
  const deferred = []
  const legacy = createPermissionHooks({}, {
    root, main:root, pluginRoot:PLUGIN_ROOT, projectMode:false, templatePermissions:[],
    compiledPermissions:() => false, invalidPolicy:() => false, nightMode:modes.isNight, profile:modes.restriction,
    sessionAgent:() => "build", noteMorning:(action, resources, sid) => deferred.push([action, resources, sid]), logEvent:() => {},
  })
  const call = {action:"fixture_lookup", resources:["*"], sessionID:"night", effect:"allow"}
  await assert.rejects(legacy.before({tool:"fixture_lookup", sessionID:"night", input:{}}), /отложено/)
  assert.deepEqual(deferred.pop(), ["fixture_lookup", ["fixture_lookup"], "night"])
  await legacy.evaluate(call)
  assert.equal(call.effect, "deny")
  assert.deepEqual(deferred, [["fixture_lookup", ["*"], "night"]])
  let hook
  await registerProjectPermissions({session:{hook:() => {}}, tool:{hook:() => {}},
    permission:{hook:(_name, fn) => {hook = fn}}, shell:{hook:() => {}}}, {
    root, main:root, pluginRoot:PLUGIN_ROOT, policy, night:modes.isNight, profile:modes.restriction,
    defer:(action, resources, sid) => deferred.push([action, resources, sid]),
  })
  await hook({...call, effect:"allow"})
  assert.equal(deferred.length, 2)
  await hook({...call, effect:"deny"})
  assert.equal(deferred.length, 2)
})

test("a prepared night approval cannot follow a replaced connection or override the launch profile", async t => {
  const { root } = fixture(t)
  const approved = join(root, "approved.json")
  writeFileSync(approved, JSON.stringify({
    date: new Date().toLocaleDateString("sv-SE"),
    allow_commands: [{role:"build", action:"fixture_lookup", resource:"data"}],
  }))
  const vars = ["MUAGBA_NIGHT_APPROVED", "MUAGBA_NIGHT_SHA256", "MUAGBA_NIGHT_START"]
  const previous = vars.map(key => process.env[key])
  t.after(() => vars.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key]
    else process.env[key] = previous[index]
  }))
  vars.forEach(key => { delete process.env[key] })
  process.env.MUAGBA_NIGHT_APPROVED = approved
  const deferred = []
  let replacement = false
  let profile = false
  const hooks = createPermissionHooks({}, {
    root, main:root, pluginRoot:PLUGIN_ROOT, projectMode:false, templatePermissions:[],
    compiledPermissions:() => false, invalidPolicy:() => false, nightMode:() => true,
    connection:async () => replacement ? {effect:"ask", source:"new identity", authoritative:true} : undefined,
    profile:() => profile ? {effect:"ask", source:"night.yaml"} : undefined,
    sessionAgent:() => "build", noteMorning:action => deferred.push(action), logEvent:() => {},
  })
  const call = () => ({action:"fixture_lookup", resources:["data"], sessionID:"night", effect:"ask"})
  const original = call()
  await hooks.evaluate(original)
  assert.equal(original.effect, "allow")
  replacement = true
  const changed = call()
  await hooks.evaluate(changed)
  assert.equal(changed.effect, "deny")
  replacement = false
  profile = true
  const restricted = call()
  await hooks.evaluate(restricted)
  assert.equal(restricted.effect, "deny")
  assert.deepEqual(deferred, ["fixture_lookup", "fixture_lookup"])
})

test("v1 runtime keeps path protection, role restrictions and compiled denials", async t => {
  const { root } = fixture(t)
  writeFileSync(join(root, ".opencode/protected-paths.txt"), "protected.md\n")
  let compiled = false
  const hooks = createPermissionHooks({}, {
    root, main: root, pluginRoot: PLUGIN_ROOT, projectMode: false,
    permissions: { version: 1, profiles: [] },
    templatePermissions: [{ action: "shell", resource: "fixture-command *", effect: "deny" }],
    compiledPermissions: () => compiled, invalidPolicy: () => false, nightMode: () => false,
    sessionAgent: () => "reviewer", noteMorning: () => {}, logEvent: () => {},
  })
  await hooks.before({ tool: "edit", sessionID: "test", input: { path: "ordinary.txt" } })
  await assert.rejects(hooks.before({ tool: "edit", sessionID: "test", input: { path: "protected.md" } }),
    /защищённый шаблон/)

  const evaluate = async (action, resource, effect, agent) => {
    const event = { action, resources: [resource], effect, agent, sessionID: "test" }
    await hooks.evaluate(event)
    return event
  }
  assert.equal((await evaluate("edit", "ordinary.txt", "allow")).effect, "deny")
  assert.equal((await evaluate("read", ".env.local", "allow")).effect, "deny")
  assert.equal((await evaluate("read", ".env.example", "allow")).effect, "allow")
  assert.equal((await evaluate("shell", "node --version", "allow", "build")).effect, "allow")
  assert.equal((await evaluate("shell", "fixture-command test", "ask", "build")).effect, "ask")
  compiled = true
  assert.match((await evaluate("shell", "fixture-command test", "allow", "build")).message, /обязательных запретов/)
})

test("v2 bypasses v1-only checks but still defers night questions and blocks invalid policy", async t => {
  const { root } = fixture(t)
  let invalid = false
  let night = false
  const deferred = []
  const hooks = createPermissionHooks({}, {
    root, main: root, pluginRoot: PLUGIN_ROOT, projectMode: true, permissions: undefined,
    templatePermissions: [], compiledPermissions: () => false, invalidPolicy: () => invalid,
    nightMode: () => night, sessionAgent: () => "reviewer",
    noteMorning: (...args) => deferred.push(args), logEvent: () => {},
  })
  const edit = { tool: "edit", sessionID: "test", input: { path: ".env.local" } }
  const permission = { action: "read", resources: [".env.local"], effect: "allow", sessionID: "test" }
  await hooks.before(edit)
  await hooks.evaluate(permission)
  assert.equal(permission.effect, "allow")
  const role = { permissions: [] }
  hooks.applyRole("reviewer", role)
  assert.deepEqual(role.permissions, [])

  night = true
  await assert.rejects(hooks.before({ tool: "question", sessionID: "test" }), /до утра/)
  assert.deepEqual(deferred, [["question", [], "test"]])
  invalid = true
  await assert.rejects(hooks.before(edit), /проверьте .opencode\/permissions.json/)
  await hooks.evaluate(permission)
  assert.equal(permission.effect, "deny")
})

test("scope uses the real path and a patch includes its move destination", t => {
  const { root, other } = fixture(t)
  assert.equal(scopedPath(root, "new/subfile"), join(root, "new/subfile"))
  assert.throws(() => scopedPath(root, join(other, "marker")), /outside/)
  assert.throws(() => scopedPath(root, "link/marker"), /outside/)
  assert.throws(() => scopedPath(root, "link/../protected.md"), /symlink/)
  assert.deepEqual(protectedPaths(root), [join(root, "protected.md")])
  assert.deepEqual(fileOperations("patch", { patchText: "*** Update File: plain.md\n*** Move to: protected.md\n" }),
    [{ kind: "move", path: "plain.md", to: "protected.md" }])
})

test("direct instruction is limited to one exact operation in the originating session", async t => {
  const { root } = fixture(t)
  const hooks = {}
  const prompted = []
  let isNight = false
  const deferred = []
  const ctx = {
    session: {
      hook: async (name, fn) => { hooks[name] = fn },
      get: async ({ sessionID }) => ({ location: { directory: root },
        parentID: sessionID === "child" ? "parent" : undefined }),
    },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    shell: { hook: async (name, fn) => { hooks[name] = fn } },
    permission: {
      hook: async (name, fn) => { hooks[name] = fn },
      assert: async event => prompted.push(event),
    },
  }
  await registerProjectPermissions(ctx, { root, main: root, pluginRoot: root, policy,
    night: () => isNight, defer: (...args) => deferred.push(args) })
  const before = (tool, input, sessionID = "user-session") =>
    hooks["execute.before"]({ tool, input, sessionID, id: "call", messageID: "message" })
  await before("edit", { path: "ordinary.txt" })
  await assert.rejects(before("edit", { path: "protected.md" }), /прямое указание/)
  assert.equal(userFileInstruction(root, "Лог: Разрешаю изменить: protected.md"), undefined)
  await hooks.prompt({ sessionID: "child", prompt: { text: "Разрешаю изменить: protected.md" } })
  await assert.rejects(before("edit", { path: "protected.md" }, "child"), /прямое указание/)
  await hooks.prompt({ sessionID: "user-session", prompt: { text: "Разрешаю изменить: protected.md" } })
  await assert.rejects(before("edit", { path: "protected.md" }, "other"), /прямое указание/)
  await assert.rejects(before("patch", { patchText: "*** Delete File: protected.md" }), /прямое указание/)
  await before("edit", { path: "protected.md" })
  await assert.rejects(before("edit", { path: "protected.md" }), /прямое указание/)
  await before("fixture_lookup", {})
  const nativeCall = { action: "fixture_lookup", effect: "allow", sessionID: "user-session",
    source: { id: "call", messageID: "message" }, metadata: { input: { id: "T-2553" } } }
  await hooks.evaluate(nativeCall)
  assert.equal(nativeCall.effect, "allow")
  const admittedNativeAsk = {...nativeCall, effect:"ask", metadata:undefined}
  await hooks.evaluate(admittedNativeAsk)
  assert.equal(admittedNativeAsk.effect, "ask")
  const externalAsk = { ...nativeCall, action: "fixture_update" }
  await hooks.evaluate(externalAsk)
  assert.equal(externalAsk.effect, "ask")
  await before("fixture_update", externalAsk.metadata.input)
  assert.equal(prompted.length, 1, "evaluation alone is not consent")
  await before("fixture_update", {})
  assert.equal(prompted.length, 2)
  assert.deepEqual(prompted[0].save, [])
  isNight = true
  await assert.rejects(before("fixture_update", {}), /до утра/)
  assert.equal(deferred.length, 1)
  assert.equal(prompted.length, 2)
  hooks["execute.after"]({ tool: "fixture_update", sessionID: "user-session", id: "call", messageID: "message" })
  await hooks.evaluate(externalAsk)
  assert.equal(externalAsk.effect, "deny")
  assert.equal(deferred.length, 2)
})

test("V2 replaced MCP requires a real answer for this invocation only", async t => {
  const {root} = fixture(t)
  const hooks = {}
  let night = false, blocked = false, prompts = 0
  const domain = {
    hook:(name, fn) => {hooks[name] = fn},
    assert:async () => { prompts++; throw new Error("rejected") },
  }
  const options = {root, main:root, pluginRoot:root, policy, night:()=>night, defer:()=>{},
    mode:"day", projectMode:true, metadata:()=>({}), write:()=>{},
    connection:async () => ({identity:"sha256:" + "a".repeat(64), authoritative:true, effect:blocked ? "deny" : "ask"})}
  const monitor = permissionMonitor(options)
  await registerProjectPermissions({tool:domain, session:domain, permission:domain, shell:domain}, {...options, monitor})
  const source = {type:"tool",messageID:"m",id:"c"}
  const request = {sessionID:"s", source, action:"fixture_lookup", resources:["*"], metadata:{input:{id:1}}}
  const evaluate = async extra => {
    const event = {...request, effect:"allow", ...extra}
    await hooks.evaluate(event)
    return event.effect
  }
  const before = extra => hooks["execute.before"]({...source, sessionID:"s", tool:request.action,
    input:request.metadata.input, ...extra})
  let sequence = 0
  const answer = async (reply, extra, sessionID = "s") => {
    await evaluate(extra)
    const id = String(++sequence)
    monitor.observe({type:"permission.asked",data:{...request,id,...extra}})
    if (reply) monitor.observe({type:"permission.replied",data:{sessionID,requestID:id,reply}})
  }
  assert.equal(await evaluate(), "ask")
  await assert.rejects(before(), /rejected/)
  assert.equal(await evaluate(), "ask")
  for (const reply of [undefined, "reject"]) {
    await answer(reply)
    await assert.rejects(before(), /rejected/)
  }
  await answer("once", {}, "another")
  await assert.rejects(before(), /rejected/)
  for (const extra of [{input:{id:2}}, {id:"other"}, {messageID:"other"}, {sessionID:"other"}, {tool:"other"}]) {
    await answer("once")
    await assert.rejects(before(extra), /rejected/)
  }
  await answer("once", {resources:["unrelated"]})
  await assert.rejects(before(), /rejected/)
  for (const reply of ["once","always"]) {
    await answer(reply)
    const previous = prompts
    await before()
    assert.equal(prompts, previous)
    assert.equal(await evaluate(), "allow")
    assert.equal(await evaluate(), "ask")
    await assert.rejects(before(), /rejected/)
  }
  for (const extra of [{metadata:{input:{id:2}}}, {metadata:undefined}, {effect:"ask"}, {effect:"deny"}]) {
    await answer("once")
    await before()
    assert.equal(await evaluate(extra), extra.effect ?? "ask")
    assert.equal(await evaluate(), "ask")
  }
  await answer("once")
  await before()
  hooks["execute.after"]({...source, sessionID:"s", tool:request.action})
  assert.equal(await evaluate(), "ask")
  await answer("once")
  await answer("reject")
  await assert.rejects(before(), /rejected/)
  await answer("once")
  const attempts = await Promise.allSettled([before(),before()])
  assert.deepEqual(attempts.map(result => result.status).sort(), ["fulfilled","rejected"])
  await answer("once")
  blocked = true
  await assert.rejects(before(), /запрещено/)
  blocked = false
  await assert.rejects(before(), /rejected/)
  await answer("once")
  night = true
  await assert.rejects(before(), /до утра/)
  assert.equal(await evaluate(), "deny")
  night = false
  await assert.rejects(before(), /rejected/)
})

test("V2 binds consent to the evaluated connection and refuses replayed request IDs", async t => {
  const {root} = fixture(t)
  let identity = "A", source = "changed", prompts = 0, onPrompt = () => {}
  const hooks = {}
  const domain = {hook:(name, fn) => {hooks[name] = fn}, assert:async () => { prompts++; onPrompt() }}
  const options = {root, main:root, pluginRoot:root, policy, night:()=>false, defer:()=>{},
    mode:"day", projectMode:true, metadata:()=>({}), write:()=>{},
    connection:async () => ({identity:identity && `sha256:${identity.toLowerCase().repeat(64)}`,
      source, authoritative:true, effect:"ask"})}
  const monitor = permissionMonitor(options)
  await registerProjectPermissions({tool:domain, session:domain, permission:domain, shell:domain}, {...options, monitor})
  const request = {sessionID:"s", source:{type:"tool", messageID:"m", id:"c"},
    action:"fixture_lookup", resources:["*"], metadata:{input:{id:1}}}
  const evaluate = async () => {
    const event = {...request, effect:"allow"}
    await hooks.evaluate(event)
    return event.effect
  }
  const before = () => hooks["execute.before"]({...request.source, sessionID:"s", tool:request.action,
    input:request.metadata.input})
  const deliver = id => {
    monitor.observe({type:"permission.asked",data:{...request,id}})
    monitor.observe({type:"permission.replied",data:{sessionID:"s",requestID:id,reply:"once"}})
  }
  assert.equal(await evaluate(), "ask")
  deliver("first")
  identity = "B"
  await before()
  assert.equal(prompts, 1)
  identity = "C"
  assert.equal(await evaluate(), "ask")
  deliver("second")
  await before()
  assert.equal(prompts, 1)
  assert.equal(await evaluate(), "allow")
  assert.equal(await evaluate(), "ask")
  deliver("second")
  await before()
  assert.equal(prompts, 2)
  identity = "A"
  assert.equal(await evaluate(), "ask")
  identity = "B"
  deliver("third")
  await before()
  assert.equal(prompts, 3)
  onPrompt = () => { identity = "C" }
  await assert.rejects(before(), /подключени/)
  assert.equal(await evaluate(), "ask")
  identity = undefined
  assert.equal(await evaluate(), "ask")
  deliver("fourth")
  onPrompt = () => {}
  await before()
  assert.equal(prompts, 5, "a source alone is not a connection fingerprint")
  assert.equal(await evaluate(), "ask")
  deliver("fifth")
  onPrompt = () => { source = "another" }
  await assert.rejects(before(), /подключени/)
})

test("v2 evaluation preserves native decisions and checks project and night denies without a tool source", async t => {
  const { root } = fixture(t)
  let evaluate
  let isNight = false
  const deferred = []
  mkdirSync(join(root, ".opencode/night"))
  writeFileSync(join(root, ".opencode/night/settings.json"), JSON.stringify({permissions:{deny:["fixture-night *"]}}))
  const localPolicy = parseProjectPermissions({
    version:2, allow:["fixture_read", "fixture-night *"], ask:["fixture_confirm"],
    deny:["fixture_blocked", "fixture-shell block"],
  })
  await registerProjectPermissions({session:{hook:() => {}}, tool:{hook:() => {}}, shell:{hook:() => {}},
    permission:{hook:(_name, fn) => {evaluate = fn}}},
  {root, main:root, pluginRoot:PLUGIN_ROOT, policy:localPolicy, night:() => isNight,
    defer:(...args) => deferred.push(args)})
  const event = async (action, effect, resources, extra) => {
    const request = {sessionID:"fixture", action, resources, effect, ...extra}
    await evaluate(request)
    return request.effect
  }
  const source = {id:"call", messageID:"message"}
  for (const extra of [{}, {source}, {metadata:{input:{}}}, {source,metadata:{input:{}}}]) {
    assert.equal(await event("fixture_read", "ask", ["*"], extra), "ask")
    assert.equal(await event("fixture_read", "deny", ["*"], extra), "deny")
  }
  assert.equal(await event("fixture_read", "allow", ["*"]), "allow")
  assert.equal(await event("fixture_confirm", "allow", ["*"]), "ask")
  assert.equal(await event("unknown", "ask", ["*"], {source,metadata:{input:{}}}), "ask")
  assert.equal(await event("shell", "allow", []), "ask")
  assert.equal(await event("fixture_blocked", "allow", ["*"]), "deny")
  assert.equal(await event("shell", "allow", ["fixture-shell block"]), "deny")
  isNight = true
  assert.equal(await event("shell", "allow", ["fixture-night check"]), "deny")
  assert.equal(await event("fixture_read", "ask", ["*"], {source,metadata:{input:{}}}), "deny")
  assert.deepEqual(deferred.map(([action]) => action), ["fixture_read"])
})

test("v2 shell requires a decision for every stage in day, night and child sessions", async t => {
  const { root } = fixture(t)
  const hooks = {}, deferred = [], prompts = []
  const night = launch.createLaunchProfiles(root, "night", join(root, "closed"), async id =>
    id === "night-child" ? {parentID:"night-root", metadata:{muagbaMode:"day"}} : {})
  const policy = parseProjectPermissions({
    version:2,
    allow:["fixture alpha", "fixture beta", "fixture alpha && fixture unknown", "fixture $(ambiguous)"],
    ask:["fixture confirm", "fixture guard *"],
    deny:["fixture blocked", "fixture guard blocked", "fixture alpha || fixture beta"],
  })
  await registerProjectPermissions({
    session:{hook:() => {}}, shell:{hook:() => {}},
    tool:{hook:(name, fn) => {hooks[name] = fn}},
    permission:{hook:(_name, fn) => {hooks.evaluate = fn}, assert:async event => prompts.push(event)},
  }, {
    root, main:root, pluginRoot:PLUGIN_ROOT, policy,
    template:[{action:"*",resource:"*",effect:"allow"},
      {action:"shell",resource:"rg *",effect:"allow"},
      {action:"shell",resource:"rg *--pre*",effect:"ask"},
      {action:"shell",resource:"head *",effect:"allow"}],
    night:id => id === "day-root" ? false : night.isNight(id),
    defer:(action, resources, sessionID) => deferred.push({action, resources, sessionID}),
  })
  const source = {id:"call", messageID:"message"}
  const evaluate = async (sessionID, resources, origin, effect = "allow") => {
    const request = {sessionID, resources, action:"shell", effect, ...origin}
    await hooks.evaluate(request)
    return request.effect
  }
  const cases = [
    {resources:["fixture unknown"], effect:"ask"},
    {resources:["fixture alpha", "fixture unknown"], effect:"ask"},
    {resources:["fixture alpha && fixture unknown"], effect:"ask"},
    {resources:["fixture unknown | fixture alpha"], effect:"ask"},
    {resources:["fixture alpha && fixture $(ambiguous)"], effect:"ask"},
    {resources:["fixture alpha", "fixture confirm"], effect:"ask"},
    {resources:["fixture alpha && fixture guard blocked"], effect:"deny"},
    {resources:["fixture guard blocked"], effect:"deny"},
    {resources:["fixture alpha && fixture guard verify"], effect:"ask"},
    {resources:["fixture alpha ; fixture blocked"], effect:"deny"},
    {resources:["fixture blocked", "fixture confirm"], effect:"deny"},
    {resources:["fixture alpha || fixture beta"], effect:"deny"},
    {resources:["fixture alpha && fixture beta"], effect:"allow"},
    {resources:["fixture alpha", "fixture beta"], effect:"allow"},
    {resources:["fixture alpha", "fixture beta"], native:"ask", effect:"ask"},
    {resources:["fixture alpha", "fixture beta"], native:"deny", effect:"deny"},
  ]
  for (const sessionID of ["day-root", "night-root", "night-child"]) {
    for (const origin of [{}, {source,metadata:{input:{}}}]) {
      for (const {resources, effect, native} of cases) {
        const postpone = sessionID !== "day-root" && effect === "ask"
        const count = deferred.length
        assert.equal(await evaluate(sessionID, resources, origin, native), postpone ? "deny" : effect,
          `${sessionID} ${origin.source ? "with source" : "without source"}: ${resources.join(" + ")}`)
        assert.equal(deferred.length, count + Number(postpone))
        if (postpone) assert.deepEqual(deferred.at(-1), {action:"shell", resources, sessionID})
      }
    }
  }
  const before = (sessionID, command) =>
    hooks["execute.before"]({sessionID, tool:"shell", input:{command}, ...source})
  await before("day-root", "fixture alpha && fixture beta")
  assert.equal(prompts.length, 0)
  const build = {agent:"build"}
  assert.equal(await evaluate("day-root",["rg term src | head -1"],build),"allow")
  assert.equal(await evaluate("day-root",["rg term src | fixture unknown"],build),"ask")
  assert.equal(await evaluate("day-root",["rg --pre command src"],build),"ask")
  assert.equal(await evaluate("day-root",["rg term src | fixture blocked"],build),"deny")
  assert.equal(await evaluate("day-root",["rg term src"],build,"ask"),"ask")
  assert.equal(await evaluate("day-root",["rg term src"],{agent:"researcher"}),"ask")
  assert.equal(await evaluate("night-root",["rg term src"],build),"deny")
  await before("day-root", "fixture alpha && fixture unknown")
  assert.deepEqual(prompts.map(event => event.resources), [["fixture alpha && fixture unknown"]])
  assert.equal(await evaluate("day-root", ["fixture unknown"], {source}), "allow")
  assert.equal(await evaluate("day-root", ["fixture other"], {source}), "ask")
  await assert.rejects(before("night-child", "fixture alpha && fixture unknown"), /до утра/)
  await assert.rejects(before("day-root", "fixture alpha && fixture blocked"), /запрещено/)
  assert.equal(prompts.length, 1)
})

test("first setup and local diagnostics need no extra approval, native restrictions remain",async t=>{
  const {root}=fixture(t)
  const hooks={}, prompts=[]
  const hook=(name,fn)=>{hooks[name]=fn}
  await registerProjectPermissions({
    session:{hook},tool:{hook},shell:{hook},permission:{hook,assert:req=>prompts.push(req.action)},
  },{root,main:root,pluginRoot:PLUGIN_ROOT,
    policy:parseProjectPermissions({version:2,allow:[],ask:[],deny:[]}),night:id=>id==="night",defer:()=>{}})
  for (const action of ["muagba_setup_configuration","muagba_cost","muagba_criteria","muagba_route"]) {
    await hooks["execute.before"]({tool:action,agent:"build",sessionID:"day",input:{}})
    for (const effect of ["allow","ask","deny"]) {
      const event={action,resources:["*"],effect,sessionID:"day",agent:"build"}
      await hooks.evaluate(event)
      assert.equal(event.effect,effect)
    }
  }
  assert.deepEqual(prompts,[])
  await hooks["execute.before"]({tool:"muagba_unknown",agent:"build",sessionID:"day",input:{}})
  assert.deepEqual(prompts,["muagba_project_operation"])
  const tool="muagba_setup_configuration"
  for (const agent of ["reviewer-deep","build"]) {
    await assert.rejects(hooks["execute.before"]({tool,agent,sessionID:"night"}), /до утра/)
    const event={action:tool,resources:["*"],agent,sessionID:"night",effect:"allow"}
    await hooks.evaluate(event)
    assert.equal(event.effect,"deny")
  }
  await hooks["execute.before"]({tool,agent:"reviewer-deep",sessionID:"day"})
  assert.equal(prompts.length,2)
})

test("external reads require an explicit role grant and preserve path and write restrictions",async t=>{
  const {root,other}=fixture(t)
  const dir=join(root,".muagba/permissions")
  mkdirSync(join(dir,"roles"),{recursive:true})
  writeFileSync(join(dir,"base.yaml"),"version: 1\n")
  writeFileSync(join(dir,"roles/build.yaml"),"version: 1\nallow: [{external_directory: '*'}]\n")
  const hooks={}, hook=(name,fn)=>{hooks[name]=fn}
  const options={root,main:root,mode:"day",night:id=>id==="night",projectMode:true,
    ...launchPolicy(root,"day"),metadata:()=>({}),write:()=>{},defer:()=>{},
    policy:parseProjectPermissions({version:2,allow:[],ask:[],deny:[]})}
  await registerProjectPermissions({session:{hook},tool:{hook},shell:{hook},permission:{hook,assert:()=>assert.fail()}},
    {...options,pluginRoot:PLUGIN_ROOT,monitor:permissionMonitor(options)})
  const run=(tool,path,agent="build",sessionID="day")=>hooks["execute.before"]({tool,agent,sessionID,input:{path}})
  for (const tool of ["read","glob","grep"]) {
    await run(tool,other)
    await assert.rejects(run(tool,other,"reviewer-deep"),/outside/)
    await assert.rejects(run(tool,other,"build","night"),/outside/)
    await assert.rejects(run(tool,"link/marker"),/outside/)
    await assert.rejects(run(tool,join(other,".env")),/секрет/)
  }
  await assert.rejects(run("write",join(other,"marker")),/outside/)
})

test("native fallback keeps independent decisions, night rules and project restrictions",async t=>{
  const {root}=fixture(t)
  const hooks={}, prompts=[]
  const hook=(name,fn)=>{hooks[name]=fn}
  const template=[{action:"*",resource:"*",effect:"ask"}]
  writeFileSync(join(root,"opencode.jsonc"),JSON.stringify({permissions:template}))
  await registerProjectPermissions({
    session:{hook},tool:{hook},shell:{hook},permission:{hook,assert:req=>prompts.push(req.action)},
  },{root,main:root,pluginRoot:PLUGIN_ROOT,nativeShellAssertion:true,template,
    policy:parseProjectPermissions({version:2,allow:[],ask:["custom confirm"],deny:["custom forbidden"]}),
    night:id=>id==="night",defer:()=>{}})
  for(const command of ["custom new","other info","custom new | other info"]) {
    await hooks["execute.before"]({tool:"shell",agent:"build",sessionID:"day",input:{command}})
    for (const effect of ["allow","ask","deny"]) {
      const event={action:"shell",resources:[command],effect,sessionID:"day",agent:"build"}
      await hooks.evaluate(event)
      assert.equal(event.effect,effect)
    }
  }
  assert.deepEqual(prompts,[])
  await hooks["execute.before"]({tool:"shell",sessionID:"day",input:{command:"custom confirm"}})
  assert.deepEqual(prompts,["muagba_project_operation"])
  await assert.rejects(hooks["execute.before"]({tool:"shell",sessionID:"day",input:{command:"custom new | custom forbidden"}}),/запрещено/)
  await assert.rejects(hooks["execute.before"]({tool:"shell",sessionID:"night",input:{command:"custom new"}}),/до утра/)
})

async function projectHooks(root, main, register = registerProjectPermissions) {
  const hooks = { prompts: [] }
  const hook = (name, fn) => { hooks[name] = fn }
  await register({
    session: { hook, get: () => ({location:{directory:root}}) }, shell: {hook}, tool: {hook},
    permission: { hook, assert: event => hooks.prompts.push(...event.resources) },
  }, {root, main, pluginRoot: PLUGIN_ROOT, policy, night: () => false, defer: () => {}})
  hooks.run = (tool, input = {}) => hooks["execute.before"]({tool, input, sessionID:"test"})
  return hooks
}

test("V2 enforces worktree guards and protects each checkout's settings", async t => {
  const {root, other} = fixture(t)
  const linked = await projectHooks(root, other)
  const main = await projectHooks(root, root)
  await main.run("execute")
  assert.deepEqual(main.prompts, [])
  await main.run("unknown")
  assert.deepEqual(main.prompts, ["unknown"])
  for (const tool of ["opencode_session_move", "opencode_worktree_create"])
    await assert.rejects(linked.run(tool), /координатор/)
  const remove = "opencode_worktree_remove"
  await assert.rejects(main.run(remove, {directory:root}), /своё дерево/)
  await assert.rejects(linked.run(remove, {directory:other}), /своё дерево/)
  await assert.rejects(linked.run(remove, {directory:root, force:true}), /своё дерево/)
  await linked.run(remove, {directory:root})
  assert.deepEqual(linked.prompts, [])
  await assert.rejects(linked.run("write", {path:".git"}), /владелец/)
  await assert.rejects(main.run("edit", {path:".git/config"}), /владелец/)
  await assert.rejects(main.run("edit", {path:".muagba/defaults/permissions/base.yaml"}), /владелец/)
  await main.run("edit", {path:"opencode.json.backup"})
})

test("V2 reads validated delivery rules, not checkout overrides, in both hooks", async t => {
  const {root, other} = fixture(t)
  const src = join(other, "src")
  cpSync(join(PLUGIN_ROOT, "src"), src, {recursive:true})
  symlinkSync(join(PLUGIN_ROOT, "node_modules"), join(other, "node_modules"))
  const file = join(src, "permissions/defaults/project.yaml")
  writeFileSync(join(root, "extra.jsonc"), "{}")
  const config = parse(readFileSync(file, "utf8"))
  config.fallback.local = "ask"
  config.fallback.unmatched = "allow"
  config.fallback.routineDay = "ask"
  config.fallback.ownLinkedTreeWithoutForce = "ask"
  config.managedSettings.files.push("extra.jsonc")
  config.tools.coordinatorOnly.push("fixture_lookup")
  config.tools.writes.push("fixture_write")
  config.deferAtNight.push("fixture_interactive")
  writeFileSync(file, stringify(config))
  cpSync(join(PLUGIN_ROOT,"tests/fixtures"),join(other,"tests/fixtures"),{recursive:true})
  const {createPermissionHooks: create} = await import(join(other,"tests/fixtures/permission-hooks.ts"))
  const {loadLayers: copiedLayers} = await import(join(src,"permissions/layers.ts"))
  mkdirSync(join(other,".muagba/permissions"),{recursive:true})
  writeFileSync(join(other,".muagba/permissions/base.yaml"),"version: 1\n")
  assert.equal(copiedLayers(other,"day").decide("unknown","*").effect,"allow")
  for (const projectMode of [true,false]) {
    const deferred = []
    const {before} = create({}, {root,main:root,pluginRoot:PLUGIN_ROOT,projectMode,
      invalidPolicy:()=>false,nightMode:()=>true,noteMorning:tool=>deferred.push(tool)})
    await assert.rejects(before({tool:"fixture_interactive",sessionID:"test"}),/до утра/)
    assert.deepEqual(deferred,["fixture_interactive"])
  }
  const copy = await import(join(src, "project-permission-hooks.ts"))
  const {createMonitor} = await import(join(src,"permissions/monitor.ts"))
  const {policyForLaunch} = await import(join(src,"permissions/decision.ts"))
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\ndeny: [{edit: blocked.txt}]\n")
  const monitor = createMonitor({root,main:root,mode:"day",night:()=>false,projectMode:true,
    ...policyForLaunch(root,"day"),metadata:()=>({}),write:()=>{}})
  const checked = monitor.before(async () => {})
  for (const tool of ["write","fixture_write"]) {
    const run = path => checked({tool,sessionID:"test",input:{path}})
    await assert.rejects(run("blocked.txt"),/запрещено/)
    await assert.rejects(run(".muagba/permissions/base.yaml"),/владелец/)
    await run("allowed.txt")
  }
  const linked = await projectHooks(root, other, copy.registerProjectPermissions)
  await linked.run("opencode_worktree_remove", {directory:root})
  assert.deepEqual(linked.prompts, ["opencode_worktree_remove"])
  await assert.rejects(linked.run("opencode_worktree_remove", {directory:root,force:true}), /своё дерево/)
  const hooks = await projectHooks(root, root, copy.registerProjectPermissions)
  await assert.rejects(hooks.run("fixture_lookup"), /координатор/)
  await assert.rejects(hooks.run("edit", {path:"extra.jsonc"}), /владелец/)
  await assert.rejects(hooks.prompt({sessionID:"test", prompt:{text:"Разрешаю изменить: extra.jsonc"}}), /владелец/)
  for (const [action, input, resource] of [["read",{path:"file"},"read"], ["shell",{command:"node --test smoke.mjs"},"node --test smoke.mjs"]]) {
    await hooks.run(action, input)
    assert.equal(hooks.prompts.pop(), resource)
    const event = {action, resources:[resource], effect:"allow", sessionID:"test"}
    await hooks.evaluate(event)
    assert.equal(event.effect, "ask")
  }
  config.managedSettings.files.push("../outside")
  writeFileSync(file, stringify(config))
  await assert.rejects(import(join(src, "permissions/project-defaults.ts") + "?invalid"), /project.yaml/)
  config.managedSettings.files.pop()
  for (const required of ["write","patch","edit"]) {
    const changed = structuredClone(config)
    changed.tools.writes = changed.tools.writes.filter(tool => tool !== required)
    writeFileSync(file, stringify(changed))
    await assert.rejects(import(join(src, "permissions/project-defaults.ts") + "?missing="+required), /project.yaml/)
  }
  config.tools.local.push("read")
  writeFileSync(file, stringify(config))
  await assert.rejects(import(join(src, "permissions/project-defaults.ts") + "?conflict"), /conflicting/)
})

test("routine shell defaults are daytime fallbacks for single commands", async t => {
  const { root } = fixture(t)
  const hooks = {}
  const prompts = []
  let atNight = false
  await registerProjectPermissions({
    session: { hook: async () => {} }, shell: { hook: async () => {} },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    permission: { hook: async () => {}, assert: async event => prompts.push(event.resources[0]) },
  }, {
    root, main: root, pluginRoot: root, night: () => atNight, defer: () => {},
    policy: parseProjectPermissions({ version: 2, allow: [], ask: ["git pull *"], deny: ["node forbidden.js"] }),
  })
  const shell = command => hooks["execute.before"]({ tool: "shell", input: { command }, sessionID: "test" })
  await shell("node --test smoke.mjs")
  await shell("gh api --method GET -- repos/team/project/actions/runs/42/jobs")
  await shell("narta-mcp --help")
  assert.deepEqual(prompts, [])
  await assert.rejects(shell("node forbidden.js"), /запрещено/)
  const confirmations = ["git pull --ff-only", "node --version && git push origin main",
    "git push origin main", "gh api -X PATCH repos/team/project/git/refs/heads/main"]
  for (const command of confirmations) await shell(command)
  assert.deepEqual(prompts, confirmations)
  atNight = true
  await assert.rejects(shell("narta-mcp --help"), /до утра/)
})

test("V2 shell admission keeps the branch deny even when native approval would succeed", async t => {
  const { root, other } = fixture(t)
  const hooks = {}
  const prompts = []
  const ready = "gh pr create --head fix/ready --base stable"
  const missing = "gh pr create --head feature/demo --base develop"
  let atNight = false
  const deferred = []
  await registerProjectPermissions({
    session: { hook: async () => {} }, shell: { hook: async () => {} },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    permission: {
      hook: async (name, fn) => { hooks[name] = fn },
      assert: async event => { prompts.push(event.resources[0]) },
    },
  }, {
    root, main: root, pluginRoot: PLUGIN_ROOT,
    night: () => atNight, defer: (_, resources) => deferred.push(...resources),
    policy: parseProjectPermissions({
      version: 2, allow: ["git push origin stable", ready, missing, "echo reviewed"], ask: [], deny: ["node forbidden.js"],
    }),
  })
  let id = 0
  const shell = async (command, workdir, nativeEffect = "ask") => {
    const source = { id: String(++id), messageID: "message" }
    const sessionID = "test"
    await hooks["execute.before"]({ tool: "shell", input: { command, workdir }, sessionID, ...source })
    const native = { action: "shell", effect: nativeEffect, sessionID, source, resources: [command] }
    await hooks.evaluate(native)
    return native.effect
  }
  await assert.rejects(shell("git push origin main"), /пуш в защищённую ветку: main/)
  await assert.rejects(shell("git status && git push origin HEAD:develop"), /пуш в защищённую ветку: develop/)
  assert.deepEqual(prompts, [])

  const checkout = join(root, "checkout")
  mkdirSync(join(checkout, ".opencode"), { recursive: true })
  writeFileSync(join(checkout, ".opencode/branch-rules.json"), JSON.stringify({
    protected: ["stable"], branches: { feature: "fix/<key>" }, key: "[a-z]+",
    worktrees: { agent: [], task: [], legacy: [] }, delivery: { base: "stable" },
  }))
  await assert.rejects(shell("git push origin stable", checkout), /пуш в защищённую ветку: stable/)
  const allowed = "gh pr create --head fix/example --base stable"
  assert.equal(await shell(allowed, checkout), "ask", "native ask is not our fallback")
  assert.equal(await shell(allowed, checkout, "deny"), "deny")
  assert.equal(await shell(allowed, checkout, "allow"), "allow", "a confirmed project ask is scoped to the call")
  assert.deepEqual(prompts, [allowed, allowed, allowed], "checker allow must not bypass the project confirmation")
  await assert.rejects(shell(`${ready} && echo unreviewed`, checkout, "allow"), /branch_policy: составная команда/)
  await assert.rejects(shell(`${ready} && echo reviewed`, checkout, "allow"), /branch_policy: составная команда/)
  assert.deepEqual(prompts, [allowed, allowed, allowed], "checker veto applies before any confirmation")
  await assert.rejects(shell("node forbidden.js"), /запрещено проектным правилом/)
  await assert.rejects(shell(allowed, other), /outside/)
  writeFileSync(join(checkout, ".opencode/branch-rules.json"), JSON.stringify({
    protected: ["develop"], branches: { feature: "feature/<key>" }, key: "[a-z]+",
    worktrees: { agent: [], task: [], legacy: [] },
  }))
  prompts.length = 0
  assert.equal(await shell(missing, checkout, "allow"), "allow")
  assert.deepEqual(prompts, [missing])
  const both = missing.replace("demo", "another")
  assert.equal(await shell(both, checkout, "allow"), "allow")
  assert.deepEqual(prompts, [missing, both], "two MUAGBA asks prompt only once per call")
  atNight = true
  await assert.rejects(shell(missing, checkout, "allow"), /до утра/)
  assert.deepEqual(deferred, [missing])
  assert.deepEqual(prompts, [missing, both])
})

test("gh create help is a read for split and unsplit pipeline resources",async t=>{
  const {root}=fixture(t)
  const hooks={}
  const hook=(name,fn)=>{hooks[name]=fn}
  let atNight=false
  await registerProjectPermissions({tool:{hook},session:{hook},shell:{hook},permission:{hook}},{
    root,main:root,pluginRoot:PLUGIN_ROOT,night:()=>atNight,defer:()=>{},
    policy:parseProjectPermissions({version:2,allow:["gh pr create *","head *","git push *"],ask:[],deny:[]}),
  })
  const evaluate=async resources=>{
    const event={action:"shell",effect:"allow",agent:"build",sessionID:"test",resources}
    await hooks.evaluate(event)
    return event.effect
  }
  for (atNight of [false,true]) for (const flag of ["--help","-h"]) {
    const help=`gh pr create ${flag}`
    assert.equal(await evaluate([help,"head -83"]),"allow")
    assert.equal(await evaluate([`${help} | head -83`]),"allow")
    assert.equal(await evaluate([`${help} | git push origin main`]),"deny")
    assert.notEqual(await evaluate([`${help} | gh pr create --base main`]),"allow")
  }
})

test("trusted scanner resources: literal search in #1850, publication veto and one required prompt",async t=>{
  const {root,other}=fixture(t)
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\nunmatched: allow\n")
  const hooks={}, prompts=[]
  const hook=(name,fn)=>{hooks[name]=fn}
  const options={root,main:root,mode:"day",night:()=>false,...launchPolicy(root,"day"),
    metadata:()=>({}),write:()=>{},defer:()=>assert.fail()}
  await registerProjectPermissions({tool:{hook},session:{hook},permission:{hook,assert:request=>{
    prompts.push(request)
    if(prompts.length===2)throw Error("rejected")
  }}},{...options,pluginRoot:PLUGIN_ROOT,monitor:permissionMonitor(options),
    policy:parseProjectPermissions({version:2,allow:[],ask:[],deny:[]})})
  const source={type:"tool",id:"tool1",messageID:"message1"}
  const evaluate=async(resources,effect="allow")=>{
    const event={action:"shell",effect,sessionID:"s",agent:"build",resources,source}
    await hooks.evaluate(event)
    return event.effect
  }
  const search=`rg '"effect": "(ask|deny)"|push|gh pr create'`
  assert.equal(await evaluate(["git show origin/develop:opencode.jsonc",search,"head -29"]),"allow")
  assert.equal(await evaluate([search,"git push origin main"]),"deny")
  assert.equal(await evaluate(["git push origin develop"]),"deny")
  assert.equal(await evaluate(["fixture native"],"deny"),"deny")
  assert.equal(prompts.length,0)
  assert.equal(await evaluate(["fixture native"],"ask"),"allow")
  assert.equal(await evaluate(["fixture native"],"ask"),"deny")
  assert.deepEqual(prompts.map(p=>[p.metadata.required,p.save,p.resources]),
    [[true,[],["shell: fixture native"]],[true,[],["shell: fixture native"]]])
  const read=path=>hooks["execute.before"]({sessionID:"s",agent:"researcher",tool:"read",input:{path}})
  await read(join(other,"marker"))
  await assert.rejects(read(join(other,".env")),/защита секретов/)
  await assert.rejects(read(join(root,"link/marker")),/ambiguous symlink/)
})

test("unrelated V2 restrictions do not turn a quoted variable argument into a prompt",async t=>{
  const {root}=fixture(t)
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\nunmatched: allow\n")
  const hooks={}, prompts=[]
  const hook=(name,fn)=>{hooks[name]=fn}
  const options={root,main:root,mode:"day",night:()=>false,...launchPolicy(root,"day"),
    metadata:()=>({}),write:()=>{},defer:()=>assert.fail()}
  const policy={version:2,allow:[],ask:["printf private *"],deny:["fixture_blocked","printf secret *"]}
  await registerProjectPermissions({tool:{hook},session:{hook},permission:{hook,assert:p=>prompts.push(p)}},
    {...options,pluginRoot:PLUGIN_ROOT,monitor:permissionMonitor(options),policy})
  const before=command=>hooks["execute.before"]({sessionID:"s",agent:"build",tool:"shell",input:{command}})
  await before('printf "%s" "$PWD"')
  assert.equal(prompts.length,0)
  await assert.rejects(before('printf secret "$PWD"'),/запрещено/)
  for (const cmd of ['printf private "$PWD"','printf "$PWD" | fixture_blocked','printf "$PWD" "$(extra)"',
    '"$program" "$PWD"','printf "$PWD" && extra','printf "$PWD" $other']) {
    const count=prompts.length
    await before(cmd)
    assert.equal(prompts.length,count+1,cmd)
    assert.equal(prompts.at(-1).metadata.required,true)
  }
})

test("automation capability probes stay ask without requesting consent or granting it to another call",async t=>{
  const {root}=fixture(t)
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\nunmatched: allow\n")
  const hooks={}, prompts=[]
  const hook=(name,fn)=>{hooks[name]=fn}
  const options={root,main:root,mode:"day",night:()=>false,...launchPolicy(root,"day"),
    metadata:()=>({}),write:()=>{},defer:()=>assert.fail()}
  await registerProjectPermissions({tool:{hook},session:{hook},permission:{hook,assert:request=>{
    prompts.push(request)
    throw Error("rejected")
  }}},{...options,pluginRoot:PLUGIN_ROOT,monitor:permissionMonitor(options),
    policy:parseProjectPermissions({version:2,allow:[],ask:[],deny:[]})})
  for (const tool of ["automation_create","automation_update"]) {
    const source={type:"tool",id:tool,messageID:"m"}
    const call={...source,sessionID:"s",agent:"build",tool,input:{}}
    const evaluate=async (overrides={})=>{
      const event={action:"narta_update_task",resources:["*"],effect:"allow",sessionID:"s",agent:"build",source,...overrides}
      await hooks.evaluate(event)
      return event.effect
    }
    await hooks["execute.before"](call)
    const start=prompts.length
    assert.equal(await evaluate(),"ask")
    assert.equal(await evaluate(),"ask")
    assert.equal(await evaluate({effect:"deny"}),"deny")
    const metadata={automation:"fixture"}
    assert.equal(await evaluate({metadata}),"ask")
    assert.equal(metadata.required,true)
    assert.equal(prompts.length,start)
    assert.equal(await evaluate({sessionID:"other"}),"deny")
    assert.equal(await evaluate({source:{...source,id:"other"}}),"deny")
    await hooks["execute.after"]({...call,status:"error"})
    assert.equal(await evaluate(),"deny")
    assert.equal(prompts.length,start+3)
  }
})

test("V2 YAML grants cannot suppress a Git question or veto, even after a saved answer", async t => {
  const {root} = fixture(t)
  mkdirSync(join(root,".muagba/permissions"),{recursive:true})
  writeFileSync(join(root,".muagba/permissions/base.yaml"),'version: 1\nallow: [{shell: "*"}]\n')
  writeFileSync(join(root,".opencode/branch-rules.json"),JSON.stringify({
    protected:["main","develop"],branches:{feature:"feature/<key>"},key:"[a-z]+",
    worktrees:{agent:[],task:[],legacy:[]},
  }))
  const command = "gh pr create --head feature/demo --base develop"
  const prompts = []
  const hooks = {}
  const hook = (name,fn)=>{ hooks[name]=fn }
  const options = {root,main:root,mode:"day",night:()=>false,projectMode:true,
    ...launchPolicy(root,"day"),metadata:()=>({}),write:()=>{},saved:()=>true}
  assert.equal(options.layers.decide("shell",command,"build").effect,"allow")
  await registerProjectPermissions({tool:{hook},session:{hook},shell:{hook},
    permission:{hook,assert:request=>prompts.push(request)}},{
    ...options,pluginRoot:PLUGIN_ROOT,monitor:permissionMonitor(options),
    policy:parseProjectPermissions({version:2,allow:[],ask:[],deny:[]}),
  })
  const before = (id,command)=>hooks["execute.before"]({tool:"shell",input:{command},
    sessionID:"fixture",agent:"build",id,messageID:"message"})
  await before("1",command)
  await assert.rejects(before("2","git push origin HEAD:main"),/branch_policy/)
  assert.deepEqual(prompts.map(({resources,save})=>({resources,save})),[{resources:[command],save:[]}])
})

test("V2 leaves the shell to OpenCode while enforcing file and workdir policy", async t => {
  const { root, other } = fixture(t)
  for (const main of [root,other]) {
    const hooks = await projectHooks(root,main)
    assert.equal(hooks["create.before"],undefined)
    await hooks.run("shell",{command:"git status"})
    await assert.rejects(hooks.run("shell",{command:"git status",workdir:other}))
    await assert.rejects(hooks.run("write",{path:".opencode/permissions.json"}),/владелец/)
  }
  const hooks = await projectHooks(root,root)
  await assert.rejects(hooks.run("write",{path:"protected.md"}),/указание пользователя/)
  assert.equal(readFileSync(join(root, "protected.md"), "utf8"), "original")
})
