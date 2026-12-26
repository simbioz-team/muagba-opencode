import assert from "node:assert/strict"
import fs from "node:fs"
import {syncBuiltinESMExports} from "node:module"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {processOwner, withOrchestrationLock} from "../../src/shared/runtime-lock.ts"

test("lock recovery uses process birth, and neither foreign identity nor a temporary observation error proves death", t => {
  const tmp = fs.mkdtempSync(join(tmpdir(), "muagba-lock-proof-"))
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}))
  const path = join(tmp, "fixture.lock")
  const owner = processOwner()
  const marker = (owner, name = path) => JSON.stringify({version: 1, path: name, id: "fixture-marker", owner})
  const reused = {...owner, start: String(BigInt(owner.start) + 1n)}
  const before = marker(reused)
  fs.writeFileSync(path, before)

  const read = fs.readFileSync
  fs.readFileSync = (file, ...args) => {
    if (file === `/proc/${owner.pid}/stat`) throw Object.assign(new Error("temporary probe failure"), {code: "EIO"})
    return read(file, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.throws(() => withOrchestrationLock(path, () => assert.fail("lock was stolen")), {code: "EEXIST"})
    assert.equal(read(path, "utf8"), before)
  } finally {
    fs.readFileSync = read
    syncBuiltinESMExports()
  }

  // The actual PID is still alive, but the saved birth tick belongs to a
  // different process incarnation. Acquiring the lock never signals it.
  withOrchestrationLock(path, () => {
    assert.equal(JSON.parse(read(path, "utf8")).owner.start, owner.start)
    assert.throws(() => withOrchestrationLock(path, () => assert.fail("live lock was stolen")), {code: "EEXIST"})
  })
  assert.equal(fs.existsSync(path), false)
  for (const foreign of [
    marker({...reused, namespace: "pid:[foreign]"}),
    marker({...reused, boot: "foreign-boot"}),
    marker(reused, join(tmp, "another.lock")),
    String(owner.pid), // Old sentinels do not establish process identity.
  ]) {
    fs.writeFileSync(path, foreign)
    assert.throws(() => withOrchestrationLock(path, () => assert.fail("foreign lock was stolen")), {code: "EEXIST"})
    assert.equal(read(path, "utf8"), foreign)
  }
})
