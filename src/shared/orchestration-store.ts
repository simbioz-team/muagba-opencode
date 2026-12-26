import { randomUUID } from "node:crypto"
import {
  lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync,
  writeFileSync, appendFileSync,
} from "node:fs"
import { dirname, join, resolve as absolute } from "node:path"
import type { ExecutionPaths, RuntimePaths } from "./runtime-paths.ts"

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

function withLock<T>(path: string, fn: () => T): T {
  writeFileSync(path, String(process.pid), {flag: "wx", mode: 0o600})
  try { return fn() } finally { unlinkSync(path) }
}

export function orchestrationStore<Run, Usage>(dir: string, runtime: RuntimePaths | undefined,
  validRun: (row: unknown) => row is Run) {
  const logs = absolute(dir, "logs")
  const resolve = runtime?.refreshExecution ?? (() => ({
    execution: join(logs, "execution.json"),
    otherExecutions: [],
    usage: join(logs, "usage.jsonl"),
    usageHistory: [join(logs, "usage.jsonl")],
  }))
  const warned = new Set<string>()
  function warn(path: string) {
    if (warned.has(path)) return
    warned.add(path)
    process.emitWarning(`Cannot read part of the orchestration history: ${path}`)
  }
  function state(path: string): {runs: Run[]} {
    const text = read(path)
    if (text === undefined) return {runs: []}
    const doc = JSON.parse(text)
    if (!Array.isArray(doc?.runs) || !doc.runs.every(validRun)) throw new Error(`Invalid run history: ${path}`)
    return doc
  }
  function readRuns({execution, otherExecutions}: ExecutionPaths): {runs: Run[]} {
    return {runs: [execution, ...otherExecutions].flatMap(path => {
      try { return state(path).runs } catch { warn(path); return [] }
    })}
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
  function update<T>(fn: (value: {runs: Run[]}) => T): T {
    const transaction = () => {
      // Resolve while holding the repository lock: a worktree or an old
      // store may have appeared since this process started.
      const {execution, otherExecutions} = resolve()
      const divergent = otherExecutions.find(path => present(path) || present(path + ".lock"))
      if (divergent)
        throw new Error(`Multiple orchestration stores: ${divergent}. Preserve and reconcile legacy state before updating.`)
      writable(execution)
      return withLock(execution + ".lock", () => {
        const value = state(execution)
        const result = fn(value)
        const tmp = `${execution}.${randomUUID()}`
        writeFileSync(tmp, JSON.stringify(value), {flag: "wx", mode: 0o600})
        try { renameSync(tmp, execution) } finally { if (present(tmp)) unlinkSync(tmp) }
        return result
      })
    }
    return runtime?.commonLock ? withLock(runtime.commonLock, transaction) : transaction()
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
    update,
    appendUsage(row: Usage) {
      const {usage} = resolve()
      writable(usage)
      appendFileSync(usage, JSON.stringify(row) + "\n", {mode: 0o600})
    },
  }
}
