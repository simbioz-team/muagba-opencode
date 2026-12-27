import { createHash, randomUUID } from "node:crypto"
import { blocksDirectDispatch } from "./permissions/delegation.ts"
import { modelName, resolvePreset, route, select, type Work, type Policy, type CatalogModel } from "./routing.ts"
import { usageCollector, report, csv, type Binding, type Scope, type Usage, type Prices, type UsageFilter } from "./usage.ts"
import type { GateFailure } from "./gate.ts"
import type { RuntimePaths } from "./shared/runtime-paths.ts"
import { orchestrationStore } from "./shared/orchestration-store.ts"
import { ownerExited, processOwner, type ProcessOwner } from "./shared/runtime-lock.ts"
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
  gateClaim?: {id: string; owner?: ProcessOwner}
  startOwner?: ProcessOwner
}
export type Run = Scope & {
  coordinator: string; steps: (Step & { attempts: Attempt[] })[]; paused: boolean
  closed?: boolean; conclusion?: string
  coordinatorTransfers?: { from: string; to: string; at: number }[]
}
type Direct = {id: string; owner: ProcessOwner; sessionID?: string}
type State = { runs: Run[]; direct?: Direct[] }
export type GateOutcome = {
  status: "checking" | "blocked" | "failed"; gate: string; head?: string; gateFailure?: GateFailure
}
type GateReceipt = Scope & GateOutcome & {
  id: string; owner: ProcessOwner; sessionID: string; step: string; attempt: number
  ended: number
}
// A transient filesystem error creating the receipt need not discard the
// measured result. A different process only ever trusts a durable receipt.
const unsavedGateReceipts = new Map<string, GateReceipt>()
const scopeKeys = ["task", "assignment", "run"] as const
const same = (a: Scope, b: Scope) => scopeKeys.every(k => a[k] === b[k])
const scopeOf = ({task, assignment, run}: Scope) => ({task, assignment, run})
const active = (attempt?: Attempt) => attempt && ["starting", "running"].includes(attempt.status)
const current = (step: Run["steps"][number]) => step.attempts.at(-1)
function recoverStart(a: Attempt) {
  if (a.status !== "starting" || (a.startOwner && !ownerExited(a.startOwner))) return
  Object.assign(a, {status:"failed", ended:Date.now(), reason:"interrupted-before-prompt"})
  delete a.startOwner
}

function checkWorkerLimit(state: State, limit: number) {
  const running = state.runs.flatMap(r => r.steps).filter(s => {
    const a = current(s)
    if (a?.startOwner) recoverStart(a)
    return active(a)
  })
  // Only a pre-prompt reservation belongs to the launcher. A child can
  // continue independently after that process has exited.
  if (state.direct) state.direct = state.direct.filter(d => d.sessionID || !ownerExited(d.owner))
  if (running.length + (state.direct?.length ?? 0) >= limit)
    throw new Error(`Worker limit reached (${limit})`)
  return running
}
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
  validateEdges(ids, s => s.needs ?? [])
  validateEdges(ids, parentsOf)
}

const parentsOf = (step: Step) => step.parent ? [step.parent] : []

function validateEdges(ids: Map<string, Step>, edges: (step: Step) => string[]) {
  const done = new Set<string>()
  const path = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    const step = ids.get(id)
    if (!step || path.has(id)) throw new Error(`Unknown or cyclic step: ${id}`)
    path.add(id)
    for (const child of edges(step)) visit(child)
    path.delete(id)
    done.add(id)
  }
  for (const id of ids.keys()) visit(id)
}

const sameOwner = (a: ProcessOwner | undefined, b: ProcessOwner | undefined) =>
  !!a && !!b && a.pid === b.pid && a.uid === b.uid && a.boot === b.boot &&
  a.namespace === b.namespace && a.start === b.start

export function annotateSteps(groups: {dimension: string; key: unknown[]}[], steps: Map<string, Step>) {
  for (const group of groups) {
    if (group.dimension !== "step") continue
    const step = steps.get(JSON.stringify(group.key))
    if (step) Object.assign(group, {title:step.title, kind:step.kind, parent:step.parent})
  }
}

export function orchestration(dir: string, paths?: RuntimePaths) {
  const store = orchestrationStore<Run, Usage, Direct>(dir, paths, (row): row is Run => {
    const run = row as Run | null
    return !!run && scopeKeys.every(key => typeof run[key] === "string")
      && typeof run.coordinator === "string"
      && Array.isArray(run.steps) && run.steps.every(step =>
        step && typeof step.id === "string" && Array.isArray(step.attempts) && step.attempts.every(attempt =>
          attempt && typeof attempt.status === "string" && typeof attempt.route?.agent === "string"))
  })
  const {read: loadHistory, update} = store
  function find(state: State, scope: Scope, coordinator: string) {
    const run = state.runs.find(r => same(r, scope) && r.coordinator === coordinator)
    if (!run) throw new Error("Unknown run for this coordinator")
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
  function applyReceipt(w: NonNullable<ReturnType<typeof worker>>): boolean {
    const claim = w.attempt.gateClaim
    if (!claim || w.attempt !== current(w.step) || w.attempt.status !== "running") return false
    let receipt: GateReceipt | null | undefined
    try {
      receipt = (store.readGateReceipt(claim.id) ?? unsavedGateReceipts.get(claim.id)) as typeof receipt
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return false // Never treat a damaged receipt as successful evidence.
    }
    if (!receipt || receipt.id !== claim.id || !sameOwner(receipt.owner, claim.owner) ||
        receipt.sessionID !== w.attempt.sessionID || receipt.step !== w.step.id ||
        receipt.attempt !== w.attempt.number || !same(receipt, w.run) ||
        !["checking", "blocked", "failed"].includes(receipt.status) || typeof receipt.gate !== "string" ||
        typeof receipt.ended !== "number" || !Number.isSafeInteger(receipt.ended) ||
        (receipt.status === "checking" && (!receipt.head || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(receipt.head) ||
          !["pass", "no-check"].includes(receipt.gate)))) return false
    delete w.attempt.gateClaim
    const {status, gate, head, gateFailure, ended} = receipt
    Object.assign(w.attempt, {status, gate, head, gateFailure, ended})
    return true
  }
  function clearReceipt(id: string) {
    unsavedGateReceipts.delete(id)
    store.removeGateReceipt(id)
  }
  function binding(sessionID: string): Binding | undefined {
    const state = loadHistory()
    const w = worker(state, sessionID)
    if (w) {
      const m = w.attempt.route.model
      return { ...scopeOf(w.run), step: w.step.id, attempt: w.attempt.number, sessionID,
        role: w.attempt.route.agent, requested: modelName(m)! }
    }
    const run = state.runs.find(r => !r.closed && r.coordinator === sessionID)
    if (run) return { ...scopeOf(run), step: "orchestration", attempt: 1, sessionID, role: "coordinator" }
  }
  const collect = usageCollector(binding, store.appendUsage)
  return {
    collect,
    binding,
    hasState: store.hasState,
    snapshot: store.snapshot,
    directWorkers: () => loadHistory().direct ?? [],
    reserveDirect(limit: number) {
      return update(state => {
        checkWorkerLimit(state, limit)
        const id = randomUUID()
        const slots = state.direct ??= []
        slots.push({id, owner:processOwner()})
        return id
      })
    },
    bindDirect(id: string, sessionID: string) {
      update(state => {
        const slot = state.direct?.find(d => d.id === id)
        if (!slot || slot.sessionID || !sessionID) throw new Error("Invalid direct dispatch reservation")
        slot.sessionID = sessionID
      })
    },
    releaseDirect(id: string) {
      update(state => {
        state.direct = state.direct?.filter(d => d.id !== id)
        if (!state.direct?.length) delete state.direct
      })
    },
    worker: (id: string) => worker(loadHistory(), id),
    assertManagedDispatch(tool: string, sessionID: string) {
      if (!blocksDirectDispatch(tool)) return
      const state = loadHistory()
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
      if (action === "status") return status(find(loadHistory(), scope, coordinator))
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
          if (settings && action === "rework" && (a.route.writer || step.kind === "review") &&
              step.attempts.filter(attempt => attempt.status === "rework").length >= settings.maxReworkCycles)
            throw new Error("Review rework limit reached; escalate to the owner")
          a.evidence = input.evidence
          a.status = action === "accept" ? "accepted" : "rework"
          if (action === "rework") a.reason = input.reason ?? "correction"
        }
        return status(run)
      })
    },
    reserve(scope: Scope, coordinator: string, id: string, policy: Policy, catalog: CatalogModel[],
            settings?: Settings, expectedAttempts?: number, startOwner?: ProcessOwner) {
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
        const running = checkWorkerLimit(state, limits.workers)
        if (step.attempts.length >= limits.attempts ||
            (choice.writer && running.filter(s => current(s)!.route.writer).length >= limits.writers) ||
            (choice.profile === "expert" && running.filter(s => current(s)!.route.profile === "expert").length >= limits.experts) ||
            running.some(s => (choice.writer || current(s)!.route.writer) &&
              s.resources?.some(resource => step.resources?.includes(resource))))
          throw new Error("Attempt/resource limit or overlapping work")
        const effective = settings ? {policy, limits, roles:settings.roles, reuseVerifiedEvidence:settings.reuseVerifiedEvidence} :
          policy
        const policyHash = createHash("sha256").update(JSON.stringify(effective)).digest("hex")
        const attempt: Attempt = { number: step.attempts.length + 1, started: Date.now(),
          route: choice, status: "starting", policyHash, startOwner }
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
        if (a.status !== "starting") delete a.startOwner
      })
    },
    recoverStart(scope: Scope, coordinator: string, stepID: string, number: number) {
      update(state => {
        const step = find(state, scope, coordinator).steps.find(s => s.id === stepID)
        const a = step && current(step)
        if (a?.number === number) recoverStart(a)
      })
    },
    reserveGate(sessionID: string) {
      return update(state => {
        const w = worker(state, sessionID)
        if (!w || w.attempt !== current(w.step) || w.attempt.status !== "running" ||
            !w.attempt.route.writer || w.attempt.gateClaim) return undefined
        const id = randomUUID()
        w.attempt.gateClaim = {id, owner: processOwner()}
        return {id, attempt: w.attempt}
      })
    },
    rememberGateResult(sessionID: string, claim: string, outcome: GateOutcome) {
      const active = worker(loadHistory(), sessionID)
      const owner = processOwner()
      if (!active || active.attempt !== current(active.step) || active.attempt.status !== "running" ||
          active.attempt.gateClaim?.id !== claim || !sameOwner(active.attempt.gateClaim.owner, owner)) return false
      const receipt: GateReceipt = {
        ...outcome,
        ...scopeOf(active.run), id: claim, owner, sessionID, step: active.step.id, attempt: active.attempt.number,
        ended: Date.now(),
      }
      // Persist before trying the common lock. A later resume can publish
      // these exact facts even if the completing instance is still alive.
      try { store.saveGateReceipt(claim, receipt) } catch (error) {
        unsavedGateReceipts.set(claim, receipt)
        process.emitWarning(`Could not stage gate receipt ${claim}; keeping the owner's result in memory: ${(error as NodeJS.ErrnoException).code ?? "write error"}`)
      }
      return true
    },
    publishGateResult(sessionID: string, claim: string) {
      const pending = unsavedGateReceipts.get(claim)
      if (pending) {
        try {
          store.saveGateReceipt(claim, pending)
          unsavedGateReceipts.delete(claim)
        } catch { /* Still keep the owner's facts until the state commit succeeds. */ }
      }
      const published = update(state => {
        const w = worker(state, sessionID)
        return !!w && w.attempt.gateClaim?.id === claim && applyReceipt(w)
      })
      if (published) clearReceipt(claim)
      return published
    },
    recoverGate(scope: Scope, coordinator: string, sessionID: string) {
      const recovered = update(state => {
        const run = find(state, scope, coordinator)
        const w = worker(state, sessionID)
        if (!w || w.run !== run || w.attempt !== current(w.step) || w.attempt.status !== "running" ||
            !w.attempt.gateClaim) return undefined
        const {id, owner} = w.attempt.gateClaim
        if (applyReceipt(w)) return {id, applied: true}
        if (!ownerExited(owner)) return undefined
        delete w.attempt.gateClaim
        Object.assign(w.attempt, {status: "failed", gate: "interrupted", reason: "gate-interrupted", ended: Date.now()})
        return {id, applied: false}
      })
      if (recovered?.applied) clearReceipt(recovered.id)
      return recovered !== undefined
    },
    finish(sessionID: string, outcome: "checking" | "failed" | "blocked", gate?: string, head?: string, gateFailure?: GateFailure) {
      if (!active(worker(loadHistory(), sessionID)?.attempt)) return
      update(state => {
        const w = worker(state, sessionID)
        if (w && active(w.attempt) && !w.attempt.gateClaim)
          Object.assign(w.attempt, { status: outcome, ended: Date.now(), gate, head, gateFailure })
      })
    },
    accounting() {
      const parents = new Map<string, string>()
      const steps = new Map<string, Step>()
      const {runs, usage} = store.snapshot()
      const seen = new Set<string>()
      const warnings: (Scope & {issue: string})[] = []
      // Canonical records come first. A duplicate legacy scope cannot
      // overwrite the known title or parent of that run's steps.
      for (const r of runs) {
        const scope = JSON.stringify(scopeOf(r))
        if (seen.has(scope)) continue
        seen.add(scope)
        try {
          const ids = new Map(r.steps.map(s => [s.id, s]))
          if (ids.size !== r.steps.length) throw new Error("Duplicate step")
          validateEdges(ids, parentsOf)
        } catch {
          warnings.push({...scopeOf(r), issue: "invalid-parent-hierarchy"})
          continue
        }
        for (const s of r.steps) {
          const key = JSON.stringify([r.task,r.assignment,r.run,s.id])
          if (s.parent) parents.set(key, s.parent)
          steps.set(key, s)
        }
      }
      return {usage, parents, steps, warnings}
    },
    stats(filter: UsageFilter, format: string, prices?: Prices) {
      const {usage, parents, steps, warnings} = this.accounting()
      const result = report(usage, parents, filter, prices)
      if (format === "csv") return csv(result.calls)
      annotateSteps(result.groups, steps)
      const output = format === "detail" ? result : { total: result.total, groups: result.groups }
      return JSON.stringify(warnings.length ? {...output, warnings} : output)
    },
  }
}
