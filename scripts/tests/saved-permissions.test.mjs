import {test} from "node:test"
import assert from "node:assert/strict"
import {mkdtempSync, readFileSync, statSync, rmSync, existsSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {syncSavedPermissions, watchSavedPermissions} from "../../src/permissions/saved.ts"

function fixture(t) {
  const state = mkdtempSync(join(tmpdir(), "saved-"))
  t.after(() => rmSync(state, {recursive: true, force: true}))
  const file = join(state, "muagba", "project", "permissions.local.json")
  const sync = (list, project = "project") =>
    syncSavedPermissions({permission: {saved: {list}}}, project, state)
  return {state, file, sync, read: () => JSON.parse(readFileSync(file, "utf8"))}
}

const rule = {projectID: "project", id: "one", action: "shell", resource: "git status *"}
test("reconnect with unavailable location marks the last known project stale", async t => {
  const {state, read} = fixture(t)
  const handlers = new Map()
  const client = {
    location: {get: async () => ({project: {id: "project"}})},
    permission: {saved: {list: async () => [rule]}},
  }
  const stop = watchSavedPermissions({client, data: {on(name, handler) {
    handlers.set(name, handler)
    return () => handlers.delete(name)
  }}}, state)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(read().stale, false)
  client.location.get = async () => { throw Error("offline") }
  handlers.get("server.connected")()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(read().stale, true)
  stop()
  assert.equal(handlers.size, 0)
})
test("saved permissions: project isolation, private patterns, revocation and stale API", async t => {
  const {file, sync, read} = fixture(t)
  await sync(() => assert.fail(), "../project")
  assert.equal(existsSync(file), false)
  await sync(({projectID}) => {
    assert.equal(projectID, "project")
    return [rule, rule, {...rule, projectID: "other", id: "foreign"},
      {...rule, id: "two", resource: "echo secret *"}]
  })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(read().rules, [{id: "one", action: "shell", resource: "git status *"},
    {id: "two", reason: "private-or-nonportable"}])
  await sync(() => { throw Error("secret") })
  assert.deepEqual(read(), {projectID: "project", stale: true, rules: []})
  await sync(() => [])
  assert.deepEqual(read(), {projectID: "project", stale: false, rules: []})
})

test("late response cannot restore a revoked approval", async t => {
  const {sync, read} = fixture(t)
  let calls = 0
  await sync(async () => {
    if (++calls > 1) return []
    await sync(() => [])
    return [rule]
  })
  assert.deepEqual(read().rules, [])
  assert.equal(calls, 2)
})
