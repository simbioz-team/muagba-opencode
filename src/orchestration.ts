import { createHash, randomUUID } from "node:crypto"
import { blocksDirectDispatch } from "./permissions/delegation.ts"
import { modelName, resolvePreset, route, select, type Work, type Policy, type CatalogModel } from "./routing.ts"
import { usageCollector, report, csv, type Binding, type Scope, type Usage, type Prices, type UsageFilter } from "./usage.ts"
import type { GateCheck, GateFailure } from "./gate.ts"
import { gateInputs } from "./gate-inputs.ts"
import type { RuntimePaths } from "./shared/runtime-paths.ts"
import { orchestrationStore } from "./shared/orchestration-store.ts"
import { ownerExited, processOwner, type ProcessOwner } from "./shared/runtime-lock.ts"
import { maxPlanSteps, type Settings } from "./orchestration/configuration.ts"

export type Step = Work & {
  id: string; parent?: string; title: string; needs?: string[]
  resources?: string[]
}
export type Dispatch = {
  id: string; digest: string; epoch: number; started: number
  state: "uncertain" | "sent" | "rejected" | "answered" | "failed"
  answerID?: string
  reserveUSD?: number
}
type Authority = Scope & {epoch?: number}
type Attempt = {
  observation?: number
  dispatches?: Dispatch[]
  number: number; started: number; sessionID?: string; branch?: string; directory?: string; base?: string
  route: ReturnType<typeof route>; status: "starting" | "running" | "checking" | "failed" | "blocked" | "accepted" | "rework"
  evidence?: string; reason?: string; ended?: number; gate?: string; head?: string; policyHash?: string
  gateFailure?: GateFailure
  checks?: GateCheck[]
  previousGates?: {gate: string; head?: string; checks?: GateCheck[]}[]
  gateInputKey?: string
  gateClaim?: {id: string; owner?: ProcessOwner}
  startOwner?: ProcessOwner
}
export type Run = Scope & {
  managed?: boolean
  budgetUSD?: number
  narta?: {taskID:string; stepID:string; round:number}
  stopped?: boolean
  epoch?: number
  coordinator: string; steps: (Step & { attempts: Attempt[] })[]; paused: boolean
  closed?: boolean; conclusion?: string
  coordinatorTransfers?: { from: string; to: string; at: number }[]
}
type Direct = {id: string; owner: ProcessOwner; sessionID?: string}
type State = { runs: Run[]; direct?: Direct[] }
export type GateOutcome = {
  checks?: GateCheck[]
  status: "checking" | "blocked" | "failed"; gate: string; head?: string; gateFailure?: GateFailure; inputKey?: string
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
function authorize(run: Run, scope: Authority) {
  if ((scope.epoch ?? 1) !== (run.epoch ?? 1)) throw new Error("Stale coordinator epoch; request status")
}
function invalidate(run: Run) {
  run.epoch = (run.epoch ?? 1) + 1
  if (!Number.isSafeInteger(run.epoch)) throw new Error("Coordinator epoch exhausted")
  for (const step of run.steps) {
    const a = current(step)
    if (a?.status === "starting") {
      Object.assign(a, {status:"failed", ended:Date.now(), reason:"authority-changed-before-prompt"})
      delete a.startOwner
    }
  }
}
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

function capacity(state: State, step: Step, choice: Attempt["route"], policy: Policy, settings?: Settings) {
  const limits = { workers:6, writers:3, experts:2, attempts:3,
    ...resolvePreset(policy).preset.limits, ...settings?.parallelism }
  if (settings?.maxAttempts !== undefined) limits.attempts = settings.maxAttempts
  if (Object.values(limits).some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error("Invalid limits")
  const running = checkWorkerLimit(state, limits.workers)
  if ((choice.writer && running.filter(s => current(s)!.route.writer).length >= limits.writers) ||
      (choice.profile === "expert" && running.filter(s => current(s)!.route.profile === "expert").length >= limits.experts) ||
      running.some(s => (choice.writer || current(s)!.route.writer) &&
        s.resources?.some(resource => step.resources?.some(candidate => overlaps(resource,candidate)))))
    throw new Error("Attempt/resource limit or overlapping work")
  return limits
}
function overlaps(left:string,right:string) {
  const clean = (path:string) => path.trim().replace(/^\.\//,"").replace(/\/+$/,"")
  const a = clean(left), b = clean(right)
  return [a,b].some(p => !p || p === "." || /[*?\\]|(^|\/)\.\.?(\/|$)|\/\//.test(p)) ||
    a === b || a.startsWith(b+"/") || b.startsWith(a+"/")
}

function spending(run: Run, rows: Usage[]) {
  const {total} = report(rows,new Map(),scopeOf(run))
  const reservedUSD = run.steps.flatMap(s=>s.attempts).reduce((sum,a) => {
    const reserve = (a.dispatches ?? []).reduce((value,d)=>value+(d.state === "rejected" ? 0 : d.reserveUSD ?? 0),0)
    if (!reserve || !a.sessionID) return sum + reserve
    const paid = report(rows.filter(r=>r.sessionID === a.sessionID),new Map(),scopeOf(run)).total.recordedUSD
    return sum + Math.max(0,reserve-paid)
  },0)
  return {...total,reservedUSD,budgetUSD:run.budgetUSD}
}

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
      && (run.epoch === undefined || (Number.isSafeInteger(run.epoch) && run.epoch > 0))
      && Array.isArray(run.steps) && run.steps.every(step =>
        step && typeof step.id === "string" && Array.isArray(step.attempts) && step.attempts.every(attempt =>
          attempt && typeof attempt.status === "string" && typeof attempt.route?.agent === "string"))
  })
  const {read: loadHistory, update} = store
  function find(state: State, scope: Authority, coordinator: string, readOnly = false) {
    const run = state.runs.find(r => same(r, scope) && r.coordinator === coordinator)
    if (!run) throw new Error("Unknown run for this coordinator")
    if (!readOnly) authorize(run, scope)
    return run
  }
  function status(run: Run) {
    const accepted = new Set(run.steps.filter(s => current(s)?.status === "accepted").map(s => s.id))
    const ready = run.paused || run.closed ? [] : run.steps.filter(s =>
      (!current(s) || current(s)?.status === "rework") && (s.needs ?? []).every(id => accepted.has(id)))
    return { ...run, epoch:run.epoch ?? 1, ready: ready.map(s => s.id), complete: accepted.size === run.steps.length }
  }
  function worker(state: State, sessionID: string) {
    let found: {run:Run; step:Run["steps"][number]; attempt:Attempt} | undefined
    for (const run of state.runs) for (const step of run.steps) for (const attempt of step.attempts) {
      if (attempt.sessionID !== sessionID) continue
      if (found) throw new Error("Ambiguous worker binding; reconcile the run")
      found = { run, step, attempt }
    }
    return found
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
          receipt.gate !== "pass"))) return false
    delete w.attempt.gateClaim
    const {status, gate, head, gateFailure, ended, inputKey} = receipt
    // Both live publication and recovery may run long after the child exited.
    const directory = w.attempt.directory
    if (status === "checking" && (!directory || !inputKey || gateInputs(directory) !== inputKey)) {
      Object.assign(w.attempt, {status: "blocked", gate: "inputs-changed", head, ended})
    } else {
      Object.assign(w.attempt, {status, gate, head, gateFailure, ended, checks: receipt.checks, gateInputKey: inputKey})
    }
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
    spending: (run:Run)=>spending(run,store.snapshot().usage),
    binding,
    withMessageTarget<T>(scope: Scope, sessionID: string, send: () => T) {
      return store.withCurrent(state => {
        const run = find(state, scope, sessionID, true)
        if (run.managed !== true || run.paused !== false || run.stopped || run.closed ||
            state.runs.some(r => r !== run && (same(r, scope) || (!r.closed && r.coordinator === sessionID))))
          throw new Error("Expected one active managed run for this coordinator")
        return send()
      })
    },
    hasState: store.hasState,
    snapshot: store.snapshot,
    directWorkers: () => loadHistory().direct ?? [],
    stoppedWorkers: (target?: Run) => (target ? [target] : loadHistory().runs).flatMap(run =>
      run.managed && run.stopped && !run.closed ? run.steps.flatMap(step => {
        const a = current(step)
        return a?.status === "running" && !a.gateClaim && a.sessionID ? [a.sessionID] : []
      }) : []),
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
    epoch(scope: Scope, coordinator: string, previous?: string) {
      return loadHistory().runs.find(r => same(r,scope) &&
        (r.coordinator === coordinator || r.coordinator === previous))?.epoch ?? 1
    },
    assertManagedDispatch(tool: string, sessionID: string) {
      if (!blocksDirectDispatch(tool)) return
      const state = loadHistory()
      const coordinated = state.runs.some(run => !run.closed && (run.coordinator === sessionID ||
        run.coordinatorTransfers?.some(transfer => transfer.from === sessionID)))
      if (coordinated || worker(state, sessionID))
        throw new Error("This session is bound to managed work. Use muagba_run from the active coordinator session.")
    },
    recoverCoordinator(scope: Authority, previous: string, coordinator: string) {
      return update(state => {
        const run = state.runs.find(r => same(r, scope))
        if (!run || run.closed) throw new Error("No open run to recover")
        if (run.coordinator === coordinator && run.coordinatorTransfers?.at(-1)?.from === previous) {
          authorize(run, scope)
          return run.epoch ?? 1
        }
        if (run.coordinator !== previous) throw new Error("Unknown run for this coordinator")
        authorize(run, scope)
        if (worker(state, coordinator) || state.runs.some(r => !r.closed && r.coordinator === coordinator))
          throw new Error("Replacement session is already bound to a run")
        const transfers = (run.coordinatorTransfers ??= [])
        transfers.push({from:previous, to:coordinator, at:Date.now()})
        run.coordinator = coordinator
        invalidate(run)
        return run.epoch!
      })
    },
    control(scope: Scope, coordinator: string, action: string, input: any, settings?: Settings) {
      if (action === "status") return status(find(loadHistory(), scope, coordinator, true))
      return update(state => {
        if (action === "plan") {
          if (!scopeKeys.every(k => validID(scope[k]))) throw new Error("Invalid task/assignment/run")
          if (state.runs.some(r => same(r, scope) || (!r.closed && (r.coordinator === coordinator ||
              (r.task === scope.task && r.assignment === scope.assignment)))) ||
              worker(state, coordinator)) throw new Error("Run exists or session is already bound; request status")
          validate(input.steps, settings?.maxPlanSteps ?? maxPlanSteps)
          if (input.budgetUSD !== undefined && (!Number.isFinite(input.budgetUSD) || input.budgetUSD <= 0))
            throw new Error("Invalid budget")
          state.runs.push({ ...scopeOf(scope), coordinator, epoch:1, paused: false, managed:settings?.managed,
            budgetUSD:input.budgetUSD,narta:input.narta,
            steps: input.steps.map((s: Step) => ({ ...s, attempts: [] })) })
        }
        const run = find(state, scope, coordinator)
        if (run.closed) throw new Error("Closed run")
        if (run.stopped && action !== "close") throw new Error("Stopped run")
        if (action === "stop") {
          run.stopped = true
          run.paused = true
          invalidate(run)
        }
        if ((action === "pause" || action === "resume") && run.paused !== (action === "pause")) {
          run.paused = action === "pause"
          invalidate(run)
        }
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
          if (action === "accept" && a.gate === "no-check")
            throw new Error("No successful check; request rework")
          if (action === "accept" && a.gate === "pass" &&
              (!a.directory || !a.gateInputKey || gateInputs(a.directory) !== a.gateInputKey))
            throw new Error("Result changed since gate; request rework")
          if (run.managed && action === "accept" && (step.kind === "review" || step.kind === "acceptance")) {
            const reviews = run.steps.filter(s=>s.kind === "review")
            const checked = step.kind === "acceptance" ? reviews : reviews.filter(s=>current(s)?.status === "accepted")
            if (!a.head || checked.some(s=>current(s)?.status !== "accepted" || current(s)?.head !== a.head))
              throw new Error("Review and acceptance require the same verified SHA")
          }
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
        const limits = capacity(state,step,choice,policy,settings)
        if (step.attempts.length >= limits.attempts) throw new Error("Attempt/resource limit or overlapping work")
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
        const run = find(state, scope, coordinator)
        if (run.paused || run.closed) throw new Error("Run is paused or closed")
        const step = run.steps.find(s => s.id === stepID)!
        const a = current(step)
        if (a?.number !== number || !active(a)) throw new Error("Attempt no longer active")
        if (changes.sessionID !== undefined && (!changes.sessionID || a.sessionID && a.sessionID !== changes.sessionID ||
            worker(state, changes.sessionID) && a.sessionID !== changes.sessionID ||
            state.runs.some(r => r.coordinator === changes.sessionID))) throw new Error("Session already bound")
        Object.assign(a, changes)
        if (a.status !== "starting") delete a.startOwner
      })
    },
    send(scope: Authority & {reserveUSD?:number}, coordinator: string, sessionID: string, number: number, text: string, id: string,
         continuation?: {previous:string; policy:Policy; settings:Settings}) {
      return update(state => {
        const run = find(state, scope, coordinator)
        const w = worker(state, sessionID)
        if (run.paused || run.closed || !w || w.run !== run || w.attempt !== current(w.step) ||
            w.attempt.number !== number || !text.trim() || !validID(id)) throw new Error("Invalid dispatch")
        const a = w.attempt
        const digest = createHash("sha256").update(text).digest("hex")
        for (const r of state.runs) for (const s of r.steps) for (const other of s.attempts) {
          const prior = other.dispatches?.find(d => d.id === id)
          if (prior) throw new Error(other === a && prior.digest === digest ? "Already dispatched" : "Dispatch ID conflict")
        }
        if (continuation) {
          const previous = a.dispatches?.at(-1)
          if (!run.managed || a.status !== "checking" || previous?.state !== "answered" ||
              previous.id !== continuation.previous || a.gateClaim) throw new Error("Stale or unresolved dispatch")
          capacity(state,w.step,a.route,continuation.policy,continuation.settings)
          if (a.gate) (a.previousGates ??= []).push({gate: a.gate, head: a.head, checks: a.checks})
          delete a.checks
          delete a.gate
          delete a.head
          delete a.ended
          delete a.reason
        } else if (a.status !== "starting") throw new Error("Attempt not ready for dispatch")
        const delivery: Dispatch = {id, digest, epoch:run.epoch ?? 1, started:Date.now(), state:"uncertain"}
        if (run.budgetUSD !== undefined) {
          const cost = spending(run,store.snapshot().usage)
          if (!scope.reserveUSD || !Number.isFinite(scope.reserveUSD) || scope.reserveUSD <= 0 ||
              cost.unpriced || cost.recordedUSD + cost.reservedUSD + scope.reserveUSD > run.budgetUSD)
            throw new Error("Budget unavailable: check reserveUSD, unpriced calls and remaining balance")
          delivery.reserveUSD = scope.reserveUSD
        }
        ;(a.dispatches ??= []).push(delivery)
        a.status = "running"
        delete a.startOwner
        return delivery
      })
    },
    acknowledge(sessionID: string, id: string, result: "sent" | "rejected" | "uncertain", reason?: string) {
      update(state => {
        const a = worker(state, sessionID)?.attempt
        const d = a?.dispatches?.at(-1)
        if (!a || !d || d.id !== id || d.state !== "uncertain" || a.status !== "running") return
        d.state = result
        if (result === "rejected") Object.assign(a, {status:"failed", ended:Date.now(), reason})
        if (result === "uncertain") a.reason = "delivery-uncertain"
      })
    },
    beginStoppedObservation(sessionID: string) {
      return update(state => {
        const w = worker(state, sessionID)
        if (!w?.run.stopped || !w.run.managed || w.run.closed || w.attempt !== current(w.step) ||
            w.attempt.status !== "running" || w.attempt.gateClaim) return
        const a = w.attempt
        a.observation = (a.observation ?? 0) + 1
        return a.observation
      })
    },
    observe(sessionID: string, id: string, result?: {outcome:string; answer?:string}, observation?:number) {
      return update(state => {
        const w = worker(state, sessionID)
        const a = w?.attempt
        const d = a?.dispatches?.at(-1)
        if (!w || !a || a !== current(w.step) || a.status !== "running" || a.gateClaim || !d || d.id !== id) return false
        if (w.run.stopped && w.run.managed && (observation === undefined || a.observation !== observation)) return false
        if (!result) {
          a.reason = "reconciliation-required"
          return false
        }
        if (result.outcome === "succeeded" && result.answer) {
          d.answerID = result.answer
          d.state = "answered"
          delete a.reason
          // A stopped run may release a verified worker, but must never start a gate.
          if (w.run.stopped) {
            Object.assign(a,{status:"blocked",reason:"run-stopped",ended:Date.now()})
            return false
          }
          return true
        }
        if (["failed","interrupted"].includes(result.outcome)) {
          d.state = "failed"
          Object.assign(a,{status:w.run.stopped ? "blocked" : "failed",reason:result.outcome,ended:Date.now()})
        }
        return false
      })
    },
    recoverStart(scope: Scope, coordinator: string, stepID: string, number: number) {
      update(state => {
        const step = find(state, scope, coordinator).steps.find(s => s.id === stepID)
        const a = step && current(step)
        if (a?.number === number) recoverStart(a)
      })
    },
    reserveGate(sessionID: string, dispatch?:string) {
      return update(state => {
        const w = worker(state, sessionID)
        if (!w || w.run.stopped || w.attempt !== current(w.step) || w.attempt.status !== "running" ||
            !w.attempt.route.writer || w.attempt.gateClaim ||
            (w.run.managed && (!dispatch || w.attempt.dispatches?.at(-1)?.id !== dispatch ||
              w.attempt.dispatches.at(-1)?.state !== "answered"))) return undefined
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
    finish(sessionID: string, outcome: "checking" | "failed" | "blocked", gate?: string, head?: string, gateFailure?: GateFailure, dispatch?:string) {
      if (!active(worker(loadHistory(), sessionID)?.attempt)) return
      update(state => {
        const w = worker(state, sessionID)
        if (w?.run.stopped && w.run.managed) return
        if (w?.run.managed && (!dispatch || w.attempt.dispatches?.at(-1)?.id !== dispatch ||
            w.attempt.dispatches.at(-1)?.state !== "answered")) return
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
