import { randomUUID } from "node:crypto"
import {
  linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync,
  writeFileSync, appendFileSync,
} from "node:fs"
import { dirname, join, resolve as absolute } from "node:path"
import type { ExecutionPaths, RuntimePaths } from "./runtime-paths.ts"
import { reapOrchestrationLock, withOrchestrationLock } from "./runtime-lock.ts"

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"

function present(path: string): boolean {
  try { lstatSync(path); return true } catch (error) {
    if (!missing(error)) throw error
    return false
  }
}

function read(path: string): string | undefined {
  try {
    if (realpathSync(path) !== path) throw new Error("Symlink in runtime storage path")
    return readFileSync(path, "utf8")
  } catch (error) {
    if (!missing(error)) throw error
    return undefined
  }
}

function writable(path: string) {
  const dir = dirname(path)
  let ancestor = dir
  while (!present(ancestor)) ancestor = dirname(ancestor)
  if (realpathSync(ancestor) !== ancestor) throw new Error(`Symlink in runtime storage: ${path}`)
  mkdirSync(dir, {recursive: true, mode: 0o700})
  if (realpathSync(dir) !== dir || (present(path) && realpathSync(path) !== path))
    throw new Error(`Symlink in runtime storage: ${path}`)
}

type History<Run, Direct> = {runs: Run[]; direct?: Direct[]}

export function orchestrationStore<Run, Usage, Direct>(dir: string, runtime: RuntimePaths | undefined,
  validRun: (row: unknown) => row is Run) {
  const logs = absolute(dir, "logs")
  const resolve = runtime?.refreshExecution ?? (() => ({
    execution: join(logs, "execution.json"),
    otherExecutions: [],
    usage: join(logs, "usage.jsonl"),
    usageHistory: [join(logs, "usage.jsonl")],
  }))
  const warned = new Set<string>()
  const gateResults = runtime?.commonLock ? join(dirname(runtime.commonLock), "muagba-gate-results") : join(logs, "gate-results")
  function receiptPath(id: string) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw new Error("Invalid gate receipt ID")
    return join(gateResults, `${id}.json`)
  }
  function warn(path: string) {
    if (warned.has(path)) return
    warned.add(path)
    process.emitWarning(`Cannot read part of the orchestration history: ${path}`)
  }
  function state(path: string): History<Run, Direct> {
    const text = read(path)
    if (text === undefined) return {runs: []}
    const doc = JSON.parse(text)
    if (!Array.isArray(doc?.runs) || !doc.runs.every(validRun) ||
        (doc.direct !== undefined && !Array.isArray(doc.direct))) throw new Error(`Invalid run history: ${path}`)
    return doc
  }
  function readRuns({execution, otherExecutions}: ExecutionPaths): History<Run, Direct> {
    const history: History<Run, Direct> = {runs: []}
    for (const path of [execution, ...otherExecutions]) {
      try {
        const doc = state(path)
        history.runs.push(...doc.runs)
        if (doc.direct?.length) (history.direct ??= []).push(...doc.direct)
      } catch { warn(path) }
    }
    return history
  }
  function usage({usageHistory}: ExecutionPaths): Usage[] {
    return usageHistory.flatMap(path => {
      try {
        const lines = read(path)?.split("\n") ?? []
        return lines.flatMap((line, index) => {
          if (!line) return []
          try {
            const entry = JSON.parse(line)
            if (!entry || typeof entry !== "object" || typeof entry.id !== "string") throw new Error("Invalid usage row")
            return [entry]
          } catch {
            if (index !== lines.length - 1) warn(path)
            return []
          }
        })
      } catch {
        warn(path)
        return []
      }
    })
  }
  // Authority checks and state changes must see the same single store. The
  // callback runs synchronously under both locks; never wait for network I/O.
  function withCurrent<T>(fn: (value: History<Run, Direct>) => T, persist = false): T {
    const transaction = () => {
      // Resolve while holding the repository lock: a worktree or an old
      // store may have appeared since this process started.
      let paths = resolve()
      // A stale primary legacy marker must not hide a different, real state file.
      if (!present(paths.execution) && present(paths.execution + ".lock") &&
          paths.otherExecutions.some(present)) {
        reapOrchestrationLock(paths.execution + ".lock")
        paths = resolve()
      }
      const {execution, otherExecutions} = paths
      for (const other of otherExecutions) {
        if (!present(other) && present(other + ".lock")) {
          try { reapOrchestrationLock(other + ".lock") } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
          }
        }
      }
      const divergent = otherExecutions.find(path => present(path) || present(path + ".lock"))
      if (divergent)
        throw new Error(`Multiple orchestration stores: ${divergent}. Preserve and reconcile legacy state before updating.`)
      writable(execution)
      return withOrchestrationLock(execution + ".lock", () => {
        const value = state(execution)
        const result = fn(value)
        if (!persist) return result
        const tmp = `${execution}.${randomUUID()}`
        writeFileSync(tmp, JSON.stringify(value), {flag: "wx", mode: 0o600})
        try { renameSync(tmp, execution) } finally { if (present(tmp)) unlinkSync(tmp) }
        return result
      })
    }
    return runtime?.commonLock ? withOrchestrationLock(runtime.commonLock, transaction) : transaction()
  }
  return {
    hasState() {
      const {execution, otherExecutions} = resolve()
      return [execution, ...otherExecutions].some(path => present(path) || present(path + ".lock"))
    },
    read: () => readRuns(resolve()),
    snapshot() {
      const paths = resolve()
      return {...readRuns(paths), usage: usage(paths)}
    },
    withCurrent: <T>(fn: (value: History<Run, Direct>) => T) => withCurrent(fn),
    update: <T>(fn: (value: History<Run, Direct>) => T) => withCurrent(fn, true),
    saveGateReceipt(id: string, receipt: object) {
      const path = receiptPath(id)
      writable(path)
      const tmp = `${path}.${randomUUID()}.tmp`
      const text = JSON.stringify(receipt)
      writeFileSync(tmp, text, {flag: "wx", mode: 0o600})
      try { linkSync(tmp, path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || read(path) !== text) throw error
      } finally { unlinkSync(tmp) }
    },
    readGateReceipt(id: string): unknown {
      const text = read(receiptPath(id))
      return text === undefined ? undefined : JSON.parse(text)
    },
    removeGateReceipt(id: string) {
      try { unlinkSync(receiptPath(id)) } catch (error) {
        if (!missing(error)) warn(receiptPath(id))
      }
    },
    appendUsage(row: Usage) {
      const {usage} = resolve()
      writable(usage)
      appendFileSync(usage, JSON.stringify(row) + "\n", {mode: 0o600})
    },
  }
}
