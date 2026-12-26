import {execFileSync} from "node:child_process"
import {fileURLToPath} from "node:url"

const resolver = fileURLToPath(new URL("../../scripts/runtime_paths.py", import.meta.url))

export type ExecutionPaths = {
  execution: string
  otherExecutions: string[]
  usage: string
  usageHistory: string[]
}

export type RuntimePaths = ExecutionPaths & {
  journal: string | null
  morning: string | null
  localSettings: string
  commonLock: string | null
  refreshExecution: () => ExecutionPaths
}

function paths<T>(scope: string, cwd: string, ...args: string[]): T {
  return JSON.parse(execFileSync("python3", [resolver, scope, cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
  }))
}

export function runtimePaths(cwd: string): RuntimePaths {
  const {project, ...initial} = paths<Omit<RuntimePaths, "refreshExecution"> & {project: string}>("plugin", cwd)
  return {
    ...initial,
    refreshExecution: () => paths("execution", project),
  }
}

export function compactionDirectory(cwd: string): string | null {
  return paths("compaction", cwd)
}

export function checkReportDirectory(cwd: string, revision: string): string {
  return paths("check-reports", cwd, revision)
}
