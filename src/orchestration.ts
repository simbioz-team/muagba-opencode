import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, appendFileSync } from "node:fs"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { modelName, resolvePreset, route, select, type Work, type Policy, type CatalogModel } from "./routing.ts"
import { usageCollector, report, csv, type Binding, type Scope, type Usage, type Prices, type UsageFilter } from "./usage.ts"
import type { GateFailure } from "./gate.ts"
import { maxPlanSteps, type Settings } from "./orchestration/configuration.ts"

export type Step = Work & {
  id: string; parent?: string; title: string; needs?: string[]
  resources?: string[]
}
type Attempt = {
  number: number; started: number; sessionID?: string; branch?: string; directory?: string; base?: string
  route: ReturnType<typeof route>; status: "starting" | "running" | "checking" | "failed" | "blocked" | "accepted" | "rework"
  evidence?: string; reason?: string; ended?: number; gate?: string; head?: string; policyHash?: string
  gateFailure?: GateFailure
  reviewRework?: true
}
export type Run = Scope & {
  coordinator: string; steps: (Step & { attempts: Attempt[] })[]; paused: boolean
  closed?: boolean; conclusion?: string
  coordinatorTransfers?: { from: string; to: string; at: number }[]
}
type State = { runs: Run[] }
const scopeKeys = ["task", "assignment", "run"] as const
const same = (a: Scope, b: Scope) => scopeKeys.every(k => a[k] === b[k])
const scopeOf = ({task, assignment, run}: Scope) => ({task, assignment, run})
const active = (attempt?: Attempt) => attempt && ["starting", "running"].includes(attempt.status)
const current = (step: Run["steps"][number]) => step.attempts.at(-1)
const validID = (id: string) => typeof id === "string" && /^[\p{L}\d][\p{L}\d_.:-]{0,127}$/u.test(id)

function validate(steps: Step[], limit: number) {
  if (!Array.isArray(steps) || !steps.length || steps.length > limit) throw new Error(`Expected 1–${limit} steps`)
  const ids = new Map(steps.map(s => [s.id, s]))
  if (ids.size !== steps.length) throw new Error("Duplicate step")
  for (const s of steps) {
    if (!validID(s.id) || s.id === "orchestration" || !s.title?.trim()) throw new Error("Invalid step id/title")
    if (select(s).writer && !s.resources?.length) throw new Error(`List shared files/resources for ${s.id}`)
    for (const value of s.resources ?? []) if (!value.trim()) throw new Error("Empty resource")
  }
  for (const edges of [(s: Step) => s.needs ?? [], (s: Step) => s.parent ? [s.parent] : []]) {
    const done = new Set<string>()
    function visit(id: string, path: Set<string>) {
      if (done.has(id)) return
      if (!ids.has(id) || path.has(id)) throw new Error(`Unknown or cyclic step: ${id}`)
      path.add(id)
      for (const child of edges(ids.get(id)!)) visit(child, path)
      path.delete(id)
      done.add(id)
    }
    for (const id of ids.keys()) visit(id, new Set())
  }
}

export function orchestration(dir: string) {
  const logs = join(dir, "logs")
  const file = join(logs, "execution.json")
  const usageFile = join(logs, "usage.jsonl")
  const load = (): State => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { runs: [] }
  const loadUsage = (): Usage[] => {
    if (!existsSync(usageFile)) return []
    const lines = readFileSync(usageFile, "utf8").split("\n")
    return lines.flatMap((line, index) => {
      if (!line) return []
      try {
        return [JSON.parse(line)]
      } catch (error) {
        // A concurrent append can leave a partial last line in this snapshot.
        if (index === lines.length - 1) return []
        throw error
      }
    })
  }
  // No async work inside a transaction. Reserve the attempt before creating a tree/session.
  function update<T>(fn: (state: State) => T) {
    mkdirSync(logs, { recursive: true })
    const lock = file + ".lock"
    writeFileSync(lock, String(process.pid), { flag: "wx" })
    try {
      const state = load()
      const result = fn(state)
      const tmp = `${file}.${randomUUID()}`
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
      renameSync(tmp, file)
      return result
    } finally { unlinkSync(lock) }
  }
  function find(state: State, scope: Scope, coordinator: string) {
    const run = state.runs.find(r => same(r, scope))
    if (!run || run.coordinator !== coordinator) throw new Error("Unknown run for this coordinator")
    return run
  }
  function status(run: Run) {
    const accepted = new Set(run.steps.filter(s => current(s)?.status === "accepted").map(s => s.id))
    const ready = run.paused || run.closed ? [] : run.steps.filter(s =>
      (!current(s) || current(s)?.status === "rework") && (s.needs ?? []).every(id => accepted.has(id)))
    return { ...run, ready: ready.map(s => s.id), complete: accepted.size === run.steps.length }
  }
  function worker(state: State, sessionID: string) {
    for (const run of state.runs) for (const step of run.steps) {
      const attempt = step.attempts.find(a => a.sessionID === sessionID)
      if (attempt) return { run, step, attempt }
    }
  }
  function binding(sessionID: string): Binding | undefined {
    const state = load()
    const w = worker(state, sessionID)
    if (w) {
      const m = w.attempt.route.model
      return { ...scopeOf(w.run), step: w.step.id, attempt: w.attempt.number, sessionID,
        role: w.attempt.route.agent, requested: modelName(m)! }
    }
    const run = state.runs.find(r => !r.closed && r.coordinator === sessionID)
    if (run) return { ...scopeOf(run), step: "orchestration", attempt: 1, sessionID, role: "coordinator" }
  }
  const collect = usageCollector(binding, row => appendFileSync(usageFile, JSON.stringify(row) + "\n", {mode: 0o600}))
  return {
    collect,
    hasState: () => existsSync(file),
    snapshot: () => ({ runs: load().runs, usage: loadUsage() }),
    worker: (id: string) => worker(load(), id),
    assertManagedDispatch(tool: string, sessionID: string) {
      if (tool !== "subagent" && tool !== "muagba_dispatch") return
      const state = load()
      const coordinated = state.runs.some(run => !run.closed && (run.coordinator === sessionID ||
        run.coordinatorTransfers?.some(transfer => transfer.from === sessionID)))
      if (coordinated || worker(state, sessionID))
        throw new Error("This session is bound to managed work. Use muagba_run from the active coordinator session.")
    },
    recoverCoordinator(scope: Scope, previous: string, coordinator: string) {
      update(state => {
        const run = state.runs.find(r => same(r, scope))
        if (!run || run.closed) throw new Error("No open run to recover")
        if (run.coordinator === coordinator && run.coordinatorTransfers?.at(-1)?.from === previous) return
        if (run.coordinator !== previous) throw new Error("Unknown run for this coordinator")
        if (worker(state, coordinator) || state.runs.some(r => !r.closed && r.coordinator === coordinator))
          throw new Error("Replacement session is already bound to a run")
        const transfers = (run.coordinatorTransfers ??= [])
        transfers.push({from:previous, to:coordinator, at:Date.now()})
        run.coordinator = coordinator
      })
    },
    control(scope: Scope, coordinator: string, action: string, input: any, settings?: Settings) {
      if (action === "status") return status(find(load(), scope, coordinator))
      return update(state => {
        if (action === "plan") {
          if (!scopeKeys.every(k => validID(scope[k]))) throw new Error("Invalid task/assignment/run")
          if (state.runs.some(r => same(r, scope) || (!r.closed && (r.coordinator === coordinator ||
              (r.task === scope.task && r.assignment === scope.assignment)))) ||
              worker(state, coordinator)) throw new Error("Run exists or session is already bound; request status")
          validate(input.steps, settings?.maxPlanSteps ?? maxPlanSteps)
          state.runs.push({ ...scopeOf(scope), coordinator, paused: false,
            steps: input.steps.map((s: Step) => ({ ...s, attempts: [] })) })
        }
        const run = find(state, scope, coordinator)
        if (run.closed) throw new Error("Closed run")
        if (action === "pause" || action === "resume") run.paused = action === "pause"
        if (action === "close") {
          if (run.steps.some(s => active(current(s)))) throw new Error("Workers still active")
          if (!status(run).complete && !input.evidence?.trim()) throw new Error("Give a reason to close unfinished work")
          run.closed = true
          run.conclusion = input.evidence
        }
        if (action === "accept" || action === "rework") {
          const step = run.steps.find(s => s.id === input.step)
          const a = step && current(step)
          if (!step || !a || a.number !== input.attempt || !input.evidence?.trim() ||
              !(action === "accept" ? ["checking"] : ["checking","failed","blocked"]).includes(a.status))
            throw new Error("Expected current finished attempt and evidence")
          if (action === "rework" && a.status === "checking" && input.reason !== "infrastructure" &&
              (a.route.writer || step.kind === "review")) {
            if (settings && step.attempts.filter(attempt => attempt.reviewRework).length >= settings.maxReworkCycles)
              throw new Error("Review rework limit reached; escalate to the owner")
            a.reviewRework = true
          }
          a.evidence = input.evidence
          a.status = action === "accept" ? "accepted" : "rework"
          if (action === "rework") a.reason = input.reason ?? "correction"
        }
        return status(run)
      })
    },
    reserve(scope: Scope, coordinator: string, id: string, policy: Policy, catalog: CatalogModel[],
            settings?: Settings, expectedAttempts?: number) {
      return update(state => {
        const run = find(state, scope, coordinator)
        if (!status(run).ready.includes(id)) throw new Error("Step is not ready")
        const step = run.steps.find(s => s.id === id)!
        if (expectedAttempts !== undefined && step.attempts.length !== expectedAttempts)
          throw new Error("Step changed since dispatch was prepared")
        const choice = route(policy, catalog, step, current(step)?.reason === "repeated-defect",
          undefined, settings?.roles)
        const limits = { workers: 6, writers: 3, experts: 2, attempts: 3, ...resolvePreset(policy).preset.limits }
        Object.assign(limits, settings?.parallelism)
        if (settings?.maxAttempts !== undefined) limits.attempts = settings.maxAttempts
        if (Object.values(limits).some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error("Invalid limits")
        const running = state.runs.flatMap(r => r.steps).filter(s => active(current(s)))
        if (step.attempts.length >= limits.attempts || running.length >= limits.workers ||
            (choice.writer && running.filter(s => current(s)!.route.writer).length >= limits.writers) ||
            (choice.profile === "expert" && running.filter(s => current(s)!.route.profile === "expert").length >= limits.experts) ||
            running.some(s => (choice.writer || current(s)!.route.writer) &&
              s.resources?.some(resource => step.resources?.includes(resource))))
          throw new Error("Attempt/resource limit or overlapping work")
        const effective = settings ? {policy, limits, roles:settings.roles, reuseVerifiedEvidence:settings.reuseVerifiedEvidence} :
          policy
        const policyHash = createHash("sha256").update(JSON.stringify(effective)).digest("hex")
        const attempt: Attempt = { number: step.attempts.length + 1, started: Date.now(),
          route: choice, status: "starting", policyHash }
        step.attempts.push(attempt)
        return { step, attempt, policyHash }
      })
    },
    patch(scope: Scope, coordinator: string, stepID: string, number: number, changes: Partial<Attempt>) {
      update(state => {
        const step = find(state, scope, coordinator).steps.find(s => s.id === stepID)!
        const a = current(step)
        if (a?.number !== number || !active(a)) throw new Error("Attempt no longer active")
        Object.assign(a, changes)
      })
    },
    recoverStart(scope: Scope, coordinator: string, stepID: string, number: number) {
      update(state => {
        const step = find(state, scope, coordinator).steps.find(s => s.id === stepID)
        const a = step && current(step)
        if (a?.number !== number || a.status !== "starting") return
        Object.assign(a, {status:"failed", ended:Date.now(), reason:"interrupted-before-prompt"})
      })
    },
    finish(sessionID: string, outcome: "checking" | "failed" | "blocked", gate?: string, head?: string, gateFailure?: GateFailure) {
      if (!existsSync(file) || !active(worker(load(), sessionID)?.attempt)) return
      update(state => {
        const w = worker(state, sessionID)
        if (w && active(w.attempt)) Object.assign(w.attempt, { status: outcome, ended: Date.now(), gate, head, gateFailure })
      })
    },
    stats(filter: UsageFilter, format: string, prices?: Prices) {
      const parents = new Map<string, string>()
      const steps = new Map<string, Step>()
      for (const r of load().runs) for (const s of r.steps) {
        const key = JSON.stringify([r.task,r.assignment,r.run,s.id])
        if (s.parent) parents.set(key, s.parent)
        steps.set(key, s)
      }
      const result = report(loadUsage(), parents, filter, prices)
      if (format === "csv") return csv(result.calls)
      for (const group of result.groups) {
        if (group.dimension !== "step") continue
        const step = steps.get(JSON.stringify(group.key))
        if (step) Object.assign(group, {title:step.title, kind:step.kind, parent:step.parent})
      }
      return JSON.stringify(format === "detail" ? result : { total: result.total, groups: result.groups })
    },
  }
}
