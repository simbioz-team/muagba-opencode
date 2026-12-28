import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { commitChanges, readSafe, recoverChanges } from "../../src/configuration/update-store.ts"

const config = "opencode.jsonc"
const rule = ".muagba/defaults/permissions/roles/test-role.yaml"
const change = (path, before, after) => ({ path, before, after })
const plan = [change("@state", null, "private"), change(config, "old", "new"), change(rule, null, "rule")]

function project(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "permission-store-"))
  const root = join(dir, "project")
  const state = join(dir, "state")
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = state
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.mkdirSync(root)
  fs.writeFileSync(join(root, config), "old", { mode: 0o640 })
  return { root, state, storage: join(state, "muagba/permission-updates") }
}

test("private state, no writes on read, exact bytes, modes, no-op and deletion", t => {
  const { root, state, storage } = project(t)
  assert.equal(readSafe(root, "@state"), null)
  assert.equal(readSafe(root, rule), null)
  assert.equal(fs.existsSync(state), false)
  commitChanges(root, plan)
  for (const { path, after } of plan) assert.equal(readSafe(root, path), after)
  assert.equal(fs.statSync(storage).mode & 0o777, 0o700)
  const files = fs.readdirSync(storage)
  assert.equal(files.length, 1)
  const saved = join(storage, files[0])
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600)
  assert.equal(fs.statSync(join(root, config)).mode & 0o777, 0o640)
  const ino = fs.statSync(saved).ino
  commitChanges(root, [change("@state", "private", "private"), change(config, "new", "\ufeffx\r\n"), change(rule, "rule", null)])
  assert.equal(fs.statSync(saved).ino, ino)
  assert.equal(readSafe(root, config), "\ufeffx\r\n")
  assert.equal(readSafe(root, rule), null)
  fs.chmodSync(saved, 0o644)
  assert.throws(() => readSafe(root, "@state"))
  fs.chmodSync(storage, 0o755)
  assert.throws(() => recoverChanges(root))
})

test("rejects stale input, duplicates, unknown paths, symlinks, hardlinks and unsafe state roots", t => {
  const { root, state } = project(t)
  for (const path of ["../opencode.jsonc", ".muagba/local/permission-update.json", "@state/x", `${rule}/../a.yaml`, "/opencode.jsonc"]) {
    assert.throws(() => readSafe(root, path))
    assert.throws(() => commitChanges(root, [change(path, null, "x")]))
  }
  assert.throws(() => commitChanges(root, [plan[1], plan[1]]))
  assert.throws(() => commitChanges(root, [plan[0], change(config, "wrong", "new")]))
  assert.equal(readSafe(root, "@state"), null)
  fs.symlinkSync(state, join(root, ".muagba"))
  assert.throws(() => commitChanges(root, plan))
  assert.throws(() => readSafe(root, rule))
  assert.equal(readSafe(root, config), "old")
  fs.linkSync(join(root, config), join(state, "link"))
  assert.throws(() => readSafe(root, config))
  fs.unlinkSync(join(root, config))
  fs.symlinkSync(join(state, "link"), join(root, config))
  assert.throws(() => readSafe(root, config))
  process.env.XDG_STATE_HOME = join(root, "data")
  assert.throws(() => recoverChanges(root))
  assert.equal(fs.existsSync(join(root, "data")), false)
})

test("exclusive lock and immediate rollback including state on write failure", t => {
  const { root } = project(t)
  const rename = fs.renameSync
  let blocked = false
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith("/test-role.yaml")) {
      assert.throws(() => recoverChanges(root), /заблокировать/)
      blocked = true
      throw new Error("write failed")
    }
    rename(from, to)
  })
  assert.throws(() => commitChanges(root, plan), /write failed/)
  assert.ok(blocked)
  for (const { path, before } of plan) assert.equal(readSafe(root, path), before)
})

function interrupt(root) {
  const module = new URL("../../src/configuration/update-store.ts", import.meta.url)
  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: `
      import fs from "node:fs"
      import { commitChanges } from ${JSON.stringify(module.href)}
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        rename(from, to)
        if (to.endsWith("/opencode.jsonc")) process.kill(process.pid, "SIGKILL")
      }
      commitChanges(${JSON.stringify(root)}, ${JSON.stringify(plan)})
    `, encoding: "utf8", timeout: 10000,
  })
  assert.equal(child.signal, "SIGKILL", child.stderr)
}

test("SIGKILL releases lock; later edits block all recovery until resolved", t => {
  const { root, storage } = project(t)
  interrupt(root)
  assert.equal(readSafe(root, config), "new")
  for (const name of fs.readdirSync(storage)) assert.equal(fs.statSync(join(storage, name)).mode & 0o777, 0o600)
  fs.writeFileSync(join(root, config), "manual")
  assert.throws(() => recoverChanges(root), /изменён/)
  assert.equal(readSafe(root, config), "manual")
  assert.equal(readSafe(root, "@state"), "private")
  fs.writeFileSync(join(root, config), "new")
  recoverChanges(root)
  recoverChanges(root)
  assert.equal(readSafe(root, config), "old")
  assert.equal(readSafe(root, "@state"), null)
  assert.deepEqual(fs.readdirSync(storage), [])
})

test("recovery refuses a journal symlink and a journal copied from another project", t => {
  const { root, storage } = project(t)
  interrupt(root)
  const journal = join(storage, fs.readdirSync(storage).find(name => !name.endsWith(".state.json")))
  const copied = join(root, "journal")
  fs.renameSync(journal, copied)
  fs.symlinkSync(copied, journal)
  assert.throws(() => recoverChanges(root))
  fs.unlinkSync(journal)
  fs.writeFileSync(journal, JSON.stringify({ ...JSON.parse(fs.readFileSync(copied)), project: "other" }), { mode: 0o600 })
  assert.throws(() => commitChanges(root, []))
  assert.equal(readSafe(root, config), "new")
})
