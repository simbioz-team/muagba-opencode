import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs"

export type ProcessOwner = {pid: number; uid: number; boot: string; namespace: string; start: string}
type LockRecord = {version: 1; path: string; id: string; owner: ProcessOwner}

function processStat(path: string) {
  const stat = readFileSync(path, "utf8")
  // comm (field 2) is parenthesized and can itself contain a closing parenthesis.
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\s+/)
  if (!fields[0] || !/^\d+$/.test(fields[19] ?? "")) throw new Error("Cannot identify Linux process")
  return {pid: Number(stat.slice(0, stat.indexOf(" "))), state: fields[0], start: fields[19]}
}

let self: ProcessOwner | undefined
export function processOwner(): ProcessOwner {
  if (!self) {
    const observed = processStat("/proc/self/stat")
    if (observed.pid !== process.pid) throw new Error("Linux /proc does not match the process PID namespace")
    self = {
      pid: process.pid,
      uid: process.getuid!(),
      boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      namespace: readlinkSync("/proc/self/ns/pid"),
      start: observed.start,
    }
  }
  return self
}

export function ownerExited(owner: ProcessOwner | undefined): boolean {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
      typeof owner.start !== "string" || !/^\d+$/.test(owner.start)) return false
  const local = processOwner()
  if (owner.uid !== local.uid || owner.boot !== local.boot || owner.namespace !== local.namespace) return false
  try {
    if (Number(readlinkSync("/proc/self")) !== local.pid) return false
    const observed = processStat(`/proc/${owner.pid}/stat`)
    return observed.pid === owner.pid && (observed.start !== owner.start || observed.state === "Z" || observed.state === "X")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false
    // Missing /proc entries can also come from restricted visibility. Only
    // a kernel ESRCH is sufficient when the birth time cannot be compared.
    try { process.kill(owner.pid, 0); return false } catch (probe) {
      return (probe as NodeJS.ErrnoException).code === "ESRCH"
    }
  }
}

function busy(path: string) {
  return Object.assign(new Error(`Orchestration lock is held: ${path}`), {code: "EEXIST", path})
}

// A Linux flock belongs to the open file description, shared with the
// short-lived Python helper through fd 3. It remains held by this process
// until closeSync, including when a writer is killed. Never unlink the guard.
function withGuard<T>(path: string, fn: () => T): T {
  const fd = openSync(`${path}.guard`, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Not a regular orchestration guard: ${path}.guard`)
    const lock = spawnSync("python3", ["-c", [
      "import fcntl, sys",
      "try: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
      "except BlockingIOError: sys.exit(75)",
    ].join("\n")], {encoding: "utf8", stdio: ["ignore", "ignore", "pipe", fd], timeout: 5000})
    if (lock.status === 75) throw busy(path)
    if (lock.error) throw lock.error
    if (lock.status !== 0) throw new Error(`Could not acquire orchestration guard: ${path}: ${lock.stderr}`)
    return fn()
  } finally { closeSync(fd) }
}

function inspect(path: string) {
  try {
    const identity = lstatSync(path, {bigint: true})
    if (!identity.isFile() || identity.uid !== BigInt(processOwner().uid) || identity.size > 4096n)
      return {identity}
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const current = fstatSync(fd, {bigint: true})
      if (current.dev !== identity.dev || current.ino !== identity.ino) return {identity}
      const text = readFileSync(fd, "utf8")
      try {
        const record = JSON.parse(text) as LockRecord | null
        if (record?.version === 1 && record.path === path && typeof record.id === "string")
          return {identity, record}
      } catch { /* An unrecognized lock must not be retired. */ }
      return {identity}
    } finally { closeSync(fd) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

function remove(path: string, seen: NonNullable<ReturnType<typeof inspect>>) {
  const current = lstatSync(path, {bigint: true})
  if (current.dev !== seen.identity.dev || current.ino !== seen.identity.ino) throw busy(path)
  unlinkSync(path)
}

function reap(path: string) {
  const seen = inspect(path)
  if (!seen) return
  if (!ownerExited(seen.record?.owner)) throw busy(path)
  remove(path, seen)
}

export function reapOrchestrationLock(path: string): void {
  withGuard(path, () => reap(path))
}

export function withOrchestrationLock<T>(path: string, fn: () => T): T {
  return withGuard(path, () => {
    reap(path)
    const id = randomUUID()
    const record: LockRecord = {version: 1, path, id, owner: processOwner()}
    const draft = `${path}.${id}.tmp`
    writeFileSync(draft, JSON.stringify(record), {flag: "wx", mode: 0o600})
    try {
      // Keep O_EXCL semantics for older writers, and never publish an empty marker.
      try { linkSync(draft, path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw busy(path)
        throw error
      }
    } finally { unlinkSync(draft) }
    try { return fn() } finally {
      const seen = inspect(path)
      if (seen?.record?.id === id) remove(path, seen)
    }
  })
}
