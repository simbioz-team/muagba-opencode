import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { agentDir } from "./config.ts"
import { orchestration, type Run } from "./orchestration.ts"
import type { Scope, Usage } from "./usage.ts"
import { runtimePaths } from "./shared/runtime-paths.ts"

export type TaskStatus = "done" | "running" | "checking" | "blocked" | "accepted" | "pending"
export type ProgressTask = {
  id: string
  title: string
  status: TaskStatus
  roles: string[]
  tokens: number | null
}
export type TaskProgress = { feature: string; tasks: ProgressTask[] }

const taskID = /^T-?\d+$/i
const scopeKey = ({ task, assignment, run }: Scope) => JSON.stringify([task, assignment, run])

function runFeature({ task }: Run) {
  return /^(\d{3})(?=$|[-/])/.exec(task)?.[1]
}

function taskRows(text: string): ProgressTask[] {
  const tasks = new Map<string, ProgressTask>()
  for (const match of text.matchAll(/^[ \t]*[-*][ \t]+\[([ xX])\][ \t]+(?:\*\*|`)?(T-?\d+)\b(?:\*\*|`)?[ \t]*[-–:]?[ \t]*(.+)$/gim)) {
    const [, check, rawID, description] = match
    const id = rawID.toUpperCase()
    if (tasks.has(id)) continue
    const title = description.replace(/^(?:\[[^\]]+\][ \t]+)+/, "").split("→", 1)[0].trim()
    tasks.set(id, { id, title, status: check === " " ? "pending" : "done", roles: [], tokens: null })
  }
  return [...tasks.values()]
}

function stepStatus(run: Run, steps: Run["steps"]): TaskStatus {
  const states = steps.map(step => step.attempts.at(-1)?.status)
  if (!run.closed && states.some(state => state === "starting" || state === "running")) return "running"
  if (!run.closed && states.includes("checking")) return "checking"
  if (states.some(state => state === "failed" || state === "blocked" || state === "rework")) return "blocked"
  if (states.every(state => state === "accepted")) return "accepted"
  return "pending"
}

function taskForStep(step: Run["steps"][number], steps: Map<string, Run["steps"][number]>) {
  const seen = new Set<string>()
  for (let current: typeof step | undefined = step; current && !seen.has(current.id); current = steps.get(current.parent ?? "")) {
    if (taskID.test(current.id)) return current.id
    seen.add(current.id)
  }
}

export function projectTaskProgress(
  root: string, branch: string, coordinator: string, runs: Run[], usage: Usage[],
  requested?: string,
): TaskProgress | null {
  const specs = join(root, "specs")
  if (!existsSync(specs)) return null
  const features = readdirSync(specs, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^\d{3}(?:-|$)/.test(entry.name))
    .map(entry => ({ id: entry.name.slice(0, 3), file: join(specs, entry.name, "tasks.md") }))
    .filter(feature => existsSync(feature.file))
  const ownRuns = runs.filter(run => run.coordinator === coordinator).reverse()
  const fromRun = (run: Run) => features.find(feature => feature.id === runFeature(run))
  const branchID = /(?:^|\/)(\d{3})(?=$|-|\/)/.exec(branch)?.[1]
  const feature = requested ? features.find(feature => feature.id === requested)
    : ownRuns.filter(run => !run.closed).map(fromRun).find(Boolean)
    ?? features.find(feature => feature.id === branchID)
    ?? ownRuns.map(fromRun).find(Boolean)
    ?? (features.length === 1 ? features[0] : undefined)
  if (!feature) return null
  const tasks = taskRows(readFileSync(feature.file, "utf8"))
  if (!tasks.length) return null

  const selected = new Map<string, { run: Run; steps: Run["steps"] }>()
  const links = new Map<string, Map<string, string>>()
  for (const run of runs) {
    const code = runFeature(run)
    if (code !== feature.id && !(features.length === 1 && taskID.test(run.task))) continue
    const localID = code ? /^[0-9]{3}[-/](T-?\d+)$/i.exec(run.task)?.[1] : run.task
    // A task run owns all its steps; a feature run links explicit task IDs.
    const stepLinks = new Map<string, string>()
    const stepsByTask = new Map<string, Run["steps"]>()
    const stepsByID = new Map(run.steps.map(step => [step.id, step]))
    for (const step of run.steps) {
      const id = (localID ?? taskForStep(step, stepsByID))?.toUpperCase()
      if (!id) continue
      stepLinks.set(step.id, id)
      const steps = stepsByTask.get(id) ?? []
      steps.push(step)
      stepsByTask.set(id, steps)
    }
    if (localID) stepLinks.set("orchestration", localID.toUpperCase())
    links.set(scopeKey(run), stepLinks)
    for (const [id, steps] of stepsByTask) {
      const previous = selected.get(id)
      if (!run.closed || !previous || previous.run.closed) selected.set(id, { run, steps })
    }
  }

  const tokens = new Map<string, number>()
  const seen = new Set<string>()
  for (const row of usage) {
    const task = links.get(scopeKey(row))?.get(row.step)
    if (!task || seen.has(row.id)) continue
    seen.add(row.id)
    tokens.set(task, (tokens.get(task) ?? 0) + row.input + row.output + row.reasoning + row.read + row.write)
  }
  for (const task of tasks) {
    const current = selected.get(task.id)
    if (current) {
      if (task.status !== "done") task.status = stepStatus(current.run, current.steps)
      task.roles = [...new Set(current.steps.flatMap(step => step.attempts.at(-1)?.route.agent ?? []))]
    }
    task.tokens = tokens.get(task.id) ?? null
  }
  return { feature: feature.id, tasks }
}

export function progressSource(root: string) {
  return orchestration(agentDir(root), runtimePaths(root)).snapshot()
}

export function readTaskProgress(root: string, coordinator: string, requested?: string,
  source = progressSource(root)): TaskProgress | null {
  let branch = ""
  try {
    branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    // A single task list works without Git.
  }
  const { runs, usage } = source
  const progress = projectTaskProgress(root, branch, coordinator, runs, usage, requested)
  if (progress || requested) return progress
  const own = runs.filter(run => run.coordinator === coordinator).reverse()
  const run = own.find(r => !r.closed) ?? own[0]
  if (!run?.steps.length) return null
  // Без спеки показываем шаги своего поручения, не приписывая им статус задач.
  const costs = new Map<string, number>()
  const seen = new Set<string>()
  for (const row of usage) {
    if (scopeKey(row) !== scopeKey(run) || seen.has(row.id)) continue
    seen.add(row.id)
    costs.set(row.step, (costs.get(row.step) ?? 0) + row.input + row.output + row.reasoning + row.read + row.write)
  }
  return {
    feature: `· шаги ${run.task}`,
    tasks: run.steps.map(step => ({
      id: step.id, title: step.title, status: stepStatus(run, [step]),
      roles: [...new Set(step.attempts.flatMap(a => a.route.agent))],
      tokens: costs.get(step.id) ?? null,
    })),
  }
}
