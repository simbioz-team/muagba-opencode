import { execFileSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { randomInt, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { dispatchForLocation } from "./branches.ts"
import { workerPermissions } from "./permissions/delegation.ts"
import { assertProjectTree, preflightLocation, prepareLocation } from "./location-policy.ts"
import { orchestration, type GateOutcome } from "./orchestration.ts"
import {
  defaultReporting, effectiveRouting, hasOrchestrationOverrides, legacyRoutingFile, readOrchestrationSettings,
  type RoutingSelection, type Settings,
} from "./orchestration/configuration.ts"
import { executionReport } from "./orchestration/report.ts"
import { coordinatorMessage } from "./orchestration/coordinator-message.ts"
import { correlate, stoppedHistory, transcript } from "./orchestration/history.ts"
import { runRoutingAction } from "./routing-admin.ts"
import { kinds, modelName, route } from "./routing.ts"
import { recordGateFailure, runGate, treeState } from "./gate.ts"
import {gateInputs} from "./gate-inputs.ts"
import type { Scope } from "./usage.ts"
import { runtimePaths } from "./shared/runtime-paths.ts"
import { processOwner } from "./shared/runtime-lock.ts"

const text = { type: "string", minLength: 1 }
const list = { type: "array", items: text }
const scope = { task: text, assignment: text, run: text }
const work = {
  kind: { type: "string", enum: kinds }, risk: list,
  complexity: { type: "string", enum: ["normal", "high"] },
  minContext: { type: "integer", minimum: 0 },
}
function schema(properties: object, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false }
}
const step = schema({ id: text, title: text, ...work, parent: text, needs: list, resources: list },
  ["id","title","kind","risk"])
const json = (value: unknown) => ({content: JSON.stringify(value)})
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C",dir,...args], { encoding: "utf8", stdio: ["ignore","pipe","pipe"] }).trim()
const worktrees = (dir: string) =>
  git(dir, "worktree", "list", "--porcelain", "-z").split("\0")
    .filter(field => field.startsWith("worktree ")).map(field => field.slice("worktree ".length))

const isBusy = (info: any) =>
  info.time?.busy && (!info.time.idle || info.time.busy > info.time.idle)

async function transaction<T>(action: () => T | Promise<T>): Promise<T> {
  for (const ms of [25, 75, 175, 350]) {
    try { return await action() } catch (error) {
      const lock = error as NodeJS.ErrnoException
      if (lock.code !== "EEXIST" || !lock.path?.endsWith(".lock")) throw error
      await delay(ms)
    }
  }
  return action()
}

type Engine = ReturnType<typeof orchestration>

// Only explicit rejection proves non-delivery. A transport error may
// follow a successful enqueue, even if the session is not busy yet.
function rejectedPrompt(error: unknown) {
  const e = error as {_tag?: string; status?: number}
  // session.prompt protocol errors may carry only a tag, not an HTTP
  // status. Client/transport and response decoding errors stay uncertain.
  return [400,401,403,404,409,422].includes(e?.status ?? 0) || [
    "InvalidRequestError", "UnauthorizedError", "ForbiddenError", "NotFoundError",
    "LocationNotFoundError", "SessionNotFoundError", "SkillLoadError", "ConflictError",
  ].includes(e?._tag ?? "")
}

// A terminal event may have been missed while the plugin was offline.
// Check outside the lock and retire only the observed reservation by UUID.
async function reconcileDirect(ctx: any, engine: Engine) {
  for (const {id, sessionID} of engine.directWorkers()) {
    if (!sessionID) continue
    try {
      const info = await ctx.session.get({sessionID})
      if (!info || info.id !== sessionID || info.projectID !== ctx.location.project?.id ||
          isBusy(info) || !["succeeded","failed","interrupted"].includes(info.outcome)) continue
    } catch (error) {
      const e = error as {_tag?: string; status?: number}
      if (e._tag !== "NotFoundError" && e.status !== 404) continue
    }
    await transaction(() => engine.releaseDirect(id))
  }
}

export function directDispatch(ctx: any, root: string, engine?: Engine) {
  return {
    async run<T>(launch: (prompt: (sessionID: string, text: string) => Promise<void>) => Promise<T>) {
      const limit = readOrchestrationSettings(root)?.parallelism.workers
      if (limit === undefined) return launch((sessionID, text) => ctx.session.prompt({sessionID, text}))
      const store = engine ??= orchestration(join(root, ".opencode"), runtimePaths(root))
      await reconcileDirect(ctx, store)
      const id = await transaction(() => store.reserveDirect(limit))
      let bound = false
      try {
        return await launch(async (sessionID, text) => {
          await transaction(() => store.bindDirect(id, sessionID))
          bound = true
          try {
            await ctx.session.prompt({sessionID, text})
          } catch (error) {
            if (rejectedPrompt(error)) bound = false
            throw error
          }
        })
      } finally {
        if (!bound) await transaction(() => store.releaseDirect(id))
      }
    },
    async finish(sessionID: string) {
      const store = engine
      const slot = store?.directWorkers().find(d => d.sessionID === sessionID)
      if (store && slot) await transaction(() => store.releaseDirect(slot.id))
    },
  }
}

export function managed(ctx: any, root: string, models: () => Promise<any[]>, rolePolicy = false,
                        main = root, history = transcript) {
  const dir = join(root, ".opencode")
  const engine = orchestration(dir, runtimePaths(root))
  // Keep the worker bindings and lifecycle hooks even if configuration is
  // missing or invalid after a worker was started.
  const required = () => readOrchestrationSettings(main)?.managed === true
  if (!engine.hasState() && !existsSync(legacyRoutingFile(root)) && !hasOrchestrationOverrides(root) && !required()) return
  const settings = () => readOrchestrationSettings(required() ? main : root)
  const routing = (configured?: Settings): RoutingSelection => {
    const selected = effectiveRouting(required() ? main : root, configured)
    if (!selected) throw new Error("Missing routing policy: configure YAML presets or .opencode/routing.json")
    return selected
  }
  const projectID = ctx.location.project?.id
  const getSession = async (sessionID: string) => {
    const info = await ctx.session.get({ sessionID })
    if (!info) throw Object.assign(new Error("Session not found"), {_tag: "NotFoundError"})
    if (info.projectID !== projectID) throw new Error("Unexpected project")
    return info
  }
  async function recoverCoordinator(input: Scope, previous: string, coordinator: string) {
    if (previous === coordinator) throw new Error("Use regular resume in the original coordinator session")
    const replacement = await getSession(coordinator)
    if (replacement.parentID) throw new Error("Recover the run in a primary coordinator session")
    const original = await getSession(previous)
    if (replacement.location?.directory !== root || original.location?.directory !== root)
      throw new Error("Both coordinators must belong to this location")
    if (original.parentID || isBusy(original) || !["interrupted", "failed"].includes(original.outcome))
      throw new Error("Previous coordinator is not stopped with an interrupted or failed outcome")
    return engine.recoverCoordinator(input, previous, coordinator)
  }
  async function dispatch(input: any, coordinator: string, configured: Settings | undefined, selected: RoutingSelection) {
    if (!input.prompt?.trim()) throw new Error("Missing assignment prompt")
    const parent = await getSession(coordinator)
    if (parent.parentID || parent.location?.directory !== root)
      throw new Error("Dispatch managed workers in the primary coordinator's location")
    const catalog = await models()
    const run = engine.control(input, coordinator, "status", input)
    const target = run.steps.find(s => s.id === input.step)
    if (!target || !run.ready.includes(target.id)) throw new Error("Step is not ready")
    const choice = route(selected.policy, catalog, target, target.attempts.at(-1)?.reason === "repeated-defect",
      undefined, configured?.roles)
    const plan = dispatchForLocation({branch: input.branch, agent: choice.agent, projectDir: root,
      now: Date.now() * 1000 + randomInt(1000)})
    const { branch } = plan
    if (choice.writer && !branch) throw new Error("Writer requires an isolated branch")
    if (branch && plan.rules && (!choice.writer || plan.rules.rules.protected.includes(branch)))
      throw new Error("Expected an unprotected writer branch")
    if (plan.base && !plan.taskParent) throw new Error("Writer requires a configured task branch")
    const baseRef = input.base ?? plan.base
    if (!baseRef) throw new Error("Specify the expected Git base")
    const base = git(root, "rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`)
    if (plan.base && plan.base !== base) throw new Error("Expected current receiver SHA")
    if (branch) {
      const ref = `refs/heads/${branch}`
      git(root, "check-ref-format", ref)
      if (git(root, "for-each-ref", "--format=%(refname)", ref).split("\n").includes(ref))
        throw new Error(`Branch already exists: ${branch}`)
    }
    const existing = new Set(worktrees(root))
    preflightLocation(root, selected)
    await reconcileDirect(ctx, engine)
    await reconcileStopped(engine.stoppedWorkers())
    const {attempt} = await transaction(() => engine.reserve(input, coordinator, input.step,
      selected.policy, catalog, configured, target.attempts.length, processOwner()))
    const patch = (changes: Partial<typeof attempt>) =>
      engine.patch(input, coordinator, input.step, attempt.number, changes)
    const id = "msg_" + randomUUID().replaceAll("-", "").slice(0,26)
    let destination: string | undefined
    try {
      const {directory} = await ctx.worktree.create({ projectID, name: plan.worktree, from: root })
      function verifyTree() {
        if (existing.has(directory) || realpathSync(directory) !== directory ||
            !worktrees(root).includes(directory) || git(directory, "rev-parse", "--show-toplevel") !== directory)
          throw new Error(`Expected a fresh worktree in the coordinator's project: ${directory}`)
      }
      verifyTree()
      patch({ directory, branch, base })
      if (branch) git(directory, "switch", "-c", branch, base)
      else git(directory, "switch", "--detach", base)
      const verify = await prepareLocation(ctx, root, directory, choice.agent, undefined, modelName(choice.model), selected)
      const child = await ctx.session.create({
        parentID: coordinator, agent: choice.agent, model: choice.model,
        title: `muagba: ${input.task}/${input.step} #${attempt.number}`,
        permissions: workerPermissions(parent.permissions ?? [], rolePolicy),
      })
      const sessionID = child.id
      patch({sessionID})
      await ctx.session.move({sessionID, directory})
      await verify(child, coordinator)
      const actual = await getSession(sessionID)
      if (actual.parentID !== coordinator || actual.agent !== choice.agent ||
          actual.location?.directory !== directory || modelName(actual.model) !== modelName(choice.model))
        throw new Error(`Unexpected child settings: ${actual.agent} ${modelName(actual.model)} ${actual.location?.directory}`)
      verifyTree()
      if (git(directory, "rev-parse", "HEAD") !== base || git(directory, "branch", "--show-current") !== (branch ?? ""))
        throw new Error("Wrong dispatch branch or base")
      const text = [
        `${input.task}/${input.step}: ${target.title}`, `Base: ${base}`,
        `Risk: ${target.risk.join(", ") || "none"}`, `Resources: ${target.resources?.join(", ") ?? "read only"}`,
        input.prompt,
        ...(target.kind === "acceptance" && configured ? [
          "Verify each supplied criterion independently; prefer automated verification where possible. Report the method, actual result, evidence and discrepancies for each criterion.",
          configured.reuseVerifiedEvidence
            ? "Reuse only trustworthy evidence relevant to the criterion and this exact result."
            : "Do not reuse previous verification; run the applicable checks again and report what cannot be checked.",
        ] : []),
        "Return evidence, commit if changed, checks and unresolved blockers.",
      ].join("\n")
      engine.send(input, coordinator, sessionID, attempt.number, text, id)
      destination = sessionID
      await ctx.session.prompt({sessionID, id, text, metadata:{dispatch:id}})
      await transaction(() => engine.acknowledge(sessionID,id,"sent"))
      return json({sessionID, dispatch:id, step: target.id, attempt: attempt.number, directory, branch, base, ...choice})
    } catch (error) {
      // A lost prompt acknowledgement does not prove the worker stopped.
      if (destination) {
        await transaction(() => engine.acknowledge(destination!,id,rejectedPrompt(error) ? "rejected" : "uncertain",String(error)))
      } else {
        await transaction(() => patch({status: "failed", ended: Date.now(), reason: String(error)}))
      }
      throw error
    }
  }
  async function followUp(input:any, coordinator:string) {
    const run = engine.control(input,coordinator,"status",input)
    const target = run.steps.find(s => s.id === input.step)
    const a = target?.attempts.at(-1)
    const d = a?.dispatches?.at(-1)
    const configured = settings()
    if (!configured?.managed || !run.managed || !target || !a?.sessionID || !a.directory ||
        !d || d.id !== input.previousDispatch || a.number !== input.attempt ||
        a.status !== "checking" || !input.prompt?.trim()) throw new Error("Expected current verified dispatch and prompt")
    const sessionID = a.sessionID
    const parent = await getSession(coordinator)
    const child = await getSession(sessionID)
    const selected = routing(configured)
    const choice = route(selected.policy,await models(),target,target.attempts.at(-2)?.reason === "repeated-defect",
      undefined,configured.roles)
    if (parent.parentID || parent.location?.directory !== root || child.id !== sessionID ||
        child.parentID !== coordinator || child.agent !== a.route.agent || choice.agent !== child.agent ||
        modelName(choice.model) !== modelName(child.model) || modelName(child.model) !== modelName(a.route.model) ||
        child.location?.directory !== a.directory || !worktrees(root).includes(a.directory) ||
        git(a.directory,"rev-parse","HEAD") !== a.head || treeState(a.directory).dirty ||
        git(a.directory,"branch","--show-current") !== (a.branch ?? "")) throw new Error("Worker context changed")
    const verify = await prepareLocation(ctx,root,a.directory,child.agent,undefined,modelName(child.model),selected)
    await verify(child,coordinator)
    const last = correlate(await history(sessionID),a.dispatches!)
    const actual = await getSession(sessionID)
    if (isBusy(actual) || actual.outcome !== "succeeded" || last?.answer !== d.answerID ||
        last?.outcome !== "succeeded") throw new Error("Reconcile worker before continuing")
    const id = "msg_" + randomUUID().replaceAll("-","").slice(0,26)
    engine.send(input,coordinator,sessionID,a.number,input.prompt,id,{previous:d.id,policy:selected.policy,settings:configured})
    try {
      await ctx.session.prompt({sessionID,id,text:input.prompt,metadata:{dispatch:id}})
    } catch (error) {
      await transaction(()=>engine.acknowledge(sessionID,id,rejectedPrompt(error) ? "rejected" : "uncertain",String(error)))
      throw error
    }
    await transaction(()=>engine.acknowledge(sessionID,id,"sent"))
    return json({sessionID,dispatch:id,step:target.id,attempt:a.number})
  }
  // A missed idle event can hold the project's last expert slot. Reuse
  // normal verification; never close another coordinator's run or accept work.
  async function reconcileStopped(ids: string[]) {
    for (const id of ids) {
      // Fence older checks before any async reads, including a busy or
      // unavailable session that must keep its reservation.
      const observation = await transaction(()=>engine.beginStoppedObservation(id))
      if (observation === undefined) continue
      const info = await getSession(id).catch(() => undefined)
      if (info?.id !== id || !info.time?.idle || isBusy(info)) continue
      const w = engine.worker(id)
      if (!w?.run.stopped || !w.run.managed || w.run.closed || w.attempt.gateClaim ||
          w.attempt.status !== "running" || w.attempt.directory !== info.location?.directory ||
          w.attempt.route.agent !== info.agent || modelName(w.attempt.route.model) !== modelName(info.model)) continue
      await complete(id, info, observation)
    }
  }
  async function complete(sessionID: string, info: any, observation?:number) {
    const worker = engine.worker(sessionID)
    if (!worker) return false
    const attempt = worker.attempt
    if (attempt.status !== "running" || attempt.gateClaim) return true
    if (isBusy(info)) return true
    const delivery = attempt.dispatches?.at(-1)
    const busy = info.time?.busy, idle = info.time?.idle, outcome = info.outcome
    const stillIdle = async () => {
      const latest = await getSession(sessionID).catch(()=>undefined)
      return latest?.id === sessionID && !isBusy(latest) && latest.time?.busy === busy &&
        latest.time?.idle === idle && latest.outcome === outcome &&
        latest.location?.directory === attempt.directory && latest.agent === attempt.route.agent &&
        modelName(latest.model) === modelName(attempt.route.model)
    }
    if (worker.run.managed) {
      if (worker.run.stopped && observation === undefined) {
        await reconcileStopped([sessionID])
        return true
      }
      if (!delivery) return true
      const bound = info.id === sessionID && info.projectID === projectID
      const rows = bound ? await history(sessionID).catch(() => []) : []
      let observed = correlate(rows,attempt.dispatches!)
      if (!observed && bound && worker.run.stopped && info.time?.idle && attempt.base &&
          attempt.directory && info.location?.directory === attempt.directory &&
          info.agent === attempt.route.agent && modelName(info.model) === modelName(attempt.route.model))
        observed = await stoppedHistory(rows,attempt.dispatches!,attempt.directory,attempt.base)
      const matched = observed && observed.outcome === outcome ? observed : undefined
      const proceed = await transaction(async()=>{
        // A lock retry must also renew the session observation.
        if (observation !== undefined && !await stillIdle()) return false
        return engine.observe(sessionID,delivery.id,matched,observation)
      })
      if (!proceed) return true
    }
    if (modelName(info.model) !== modelName(attempt.route.model) ||
        info.location?.directory !== attempt.directory || info.agent !== attempt.route.agent) {
      engine.finish(sessionID, "blocked", "settings-mismatch",undefined,undefined,delivery?.id)
      return true
    }
    if (!attempt.route.writer) {
      engine.finish(sessionID, "checking", "read-only", attempt.base,undefined,delivery?.id)
      return true
    }
    const claim = await transaction(() => engine.reserveGate(sessionID,delivery?.id))
    if (!claim) {
      // Standalone runs have no dispatch history for reconcileStopped.
      if (!worker.run.managed && engine.worker(sessionID)?.run.stopped)
        await transaction(async()=>{
          if (idle && await stillIdle()) engine.finish(sessionID,"blocked","run-stopped")
        })
      return true
    }
    const publish = async (outcome: GateOutcome) => {
      if (engine.rememberGateResult(sessionID, claim.id, outcome))
        await transaction(() => engine.publishGateResult(sessionID, claim.id))
    }
    let result: Awaited<ReturnType<typeof runGate>>
    let before: ReturnType<typeof treeState>
    let after: ReturnType<typeof treeState>
    let inputs: string | undefined
    let unchanged: boolean
    let branch: string
    const location = claim.attempt.directory!
    try {
      before = treeState(location)
      inputs = gateInputs(location)
      result = await runGate(location, "Ready",
        Math.max(1, Number(process.env.MUAGBA_GATE_TIMEOUT || 1500)) * 1000)
      unchanged = result.ok && !!inputs && gateInputs(location) === inputs
      after = treeState(location)
      branch = git(location, "branch", "--show-current")
    } catch (error) {
      await publish({status: "failed", gate: "interrupted"})
      throw error
    }
    const failure = result.ok ? undefined : recordGateFailure(location, result, before.head)
    const sameTree = !before.dirty && !after.dirty && after.head === before.head &&
      branch === claim.attempt.branch && after.head !== claim.attempt.base
    const passed = result.ok && sameTree && unchanged
    const gate = result.timedOut ? "timeout" : result.skipped ? "no-check" :
      !result.ok ? "block" : !sameTree ? "tree-or-commit" : !unchanged ? "inputs-changed" : "pass"
    await publish({status: passed ? "checking" : "blocked", gate, head: after.head,
      gateFailure: failure, checks: result.checks, inputKey: passed ? inputs : undefined})
    return true
  }
  return {
    engine,
    complete,
    async failed(sessionID:string, reason:string) {
      if (engine.worker(sessionID)?.run.managed) return complete(sessionID,await getSession(sessionID))
      engine.finish(sessionID,"failed",reason)
    },
    before({tool,sessionID}:{tool:string;sessionID:string}) {
      if (["subagent","muagba_dispatch","opencode_session_create","opencode_session_prompt"].includes(tool) && required())
        throw new Error("Managed project: use muagba_run for all allowed starts and continuations. Check routing with muagba_route.")
      engine.assertManagedDispatch(tool,sessionID)
    },
    instruct({system}:{system:{type:"text";text:string}[]}) {
      if (required()) system.push({type:"text",text:
        "MUAGBA managed project. Answer directly when appropriate. For permitted delegation only, use muagba_run from the primary session, including the first launch. Use action=start with task, assignment, run, one step in steps, prompt and Git base, or plan then dispatch. Use status for epoch. Continue the same checked attempt with action=continue, step, attempt, previousDispatch, epoch and prompt. Never bypass blocked routing."})
    },
    register(editor: any) {
      editor.add({
        name: "muagba_route", description: "Preview the managed role, model, variant, preset and reasons without dispatch.",
        input: schema({...work, preset: text}, ["kind","risk"]),
        execute: async ({preset, ...input}: any) => {
          const configured = settings()
          return json(route(routing(configured).policy, await models(), input, false, preset, configured?.roles))
        },
      })
      editor.add({
        name: "muagba_routing",
        description: "Manage legacy .opencode/routing.json presets: list, show, use, add, edit, delete. YAML presets are edited in .muagba/orchestration/routing.yaml.",
        input: schema({
          action:{type:"string",enum:["list","show","use","add","edit","delete"]},
          name:text, description:{type:"string"}, profiles:{type:"object"}, limits:{type:"object"},
          interactive:{type:"boolean"}, confirm:{type:"boolean"},
        }, ["action"]),
        execute: async (input: any, context: any) => {
          if (settings()?.policy) throw new Error("YAML presets are active; edit .muagba/orchestration/routing.yaml")
          return json(await runRoutingAction(root, await models(), input, {
            ctx, sessionID:context?.sessionID, signal:context?.signal,
          }))
        },
      })
      editor.add({
        name: "muagba_run",
        description: "Local assignment plan. plan once with steps; status for ready IDs; advance with jobs for parallel work or dispatch one step with prompt, sources and acceptance criteria. Writers require a fresh branch. Use base to review an exact commit. Accept only checked evidence. report collects local evidence with a supplied summary and branch/PR. For an owner-assigned headquarters only: message sends prompt to the assigned primary coordinator of the specified task, assignment and run. No Narta transitions.",
        input: schema({
          ...scope, action: {type:"string", enum:["start","plan","status","dispatch","continue","advance","pause","resume","stop","accept","rework","close","report","message"]},
          narta:schema({taskID:text,stepID:text,round:{type:"integer",minimum:1}},["taskID","stepID","round"]),
          budgetUSD:{type:"number",exclusiveMinimum:0},reserveUSD:{type:"number",exclusiveMinimum:0},
          previousDispatch:text,
          jobs: {type:"array",items:schema({step:text, prompt:text, branch:text, base:text},["step","prompt"])},
          steps: {type:"array",items:step}, step:text, prompt:text, branch:text, base:text,
          previousCoordinator:{...text, description:"For resume in a replacement primary session: the stopped coordinator's session ID."},
          attempt:{type:"integer",minimum:1}, evidence:text,
          epoch:{type:"integer",minimum:1,description:"Coordinator epoch returned by status; retain it across the decision."},
          reason:{type:"string",enum:["repeated-defect","correction","infrastructure"]},
          summary:schema({done:text, checked:text, decisions:{type:"string"}, deviations:{type:"string"},
            deferred:{type:"string"}},["done","checked"]),
          pull_request:text,
        }, ["action",...Object.keys(scope)]),
        execute: async (input: any, context: any) => {
          const coordinator = context.sessionID
          if (input.action === "message") {
            if (!projectID) throw new Error("Expected project identity")
            return json(await coordinatorMessage(input, coordinator, main, root, {
              managed:required, session:getSession, checkTree:assertProjectTree,
              withTarget:engine.withMessageTarget, prompt:message=>ctx.session.prompt(message),
            }))
          }
          if (!["start","plan","status","report"].includes(input.action) && input.epoch === undefined) {
            const previous = input.action === "resume" && input.previousCoordinator
            const epoch = engine.epoch(input, coordinator, previous || undefined)
            if (epoch > 1 && required()) throw new Error("Supply the current coordinator epoch from status")
            input = {...input, epoch}
          }
          if (input.action === "continue") return followUp(input,coordinator)
          if (input.action === "plan" || input.action === "start") {
            const parent = await getSession(coordinator)
            if (parent.parentID || parent.location?.directory !== root)
              throw new Error("Plan in the primary coordinator's location")
            if (input.action === "start") {
              if (input.steps?.length !== 1 || !input.prompt?.trim()) throw new Error("Start requires one step and a prompt")
              const configured = settings()
              const selected = routing(configured)
              engine.control(input,coordinator,"plan",input,configured)
              return dispatch({...input,epoch:1,step:input.steps[0].id},coordinator,configured,selected)
            }
          }
          if (input.action === "advance") {
            const run = engine.control(input, coordinator, "status", input)
            const ready = run.ready.filter(id => input.jobs?.some((j:any) => j.step === id))
            if (!ready.length) throw new Error("No ready jobs supplied")
            const configured = settings()
            const selected = routing(configured)
            const results = await Promise.all(ready.map(async step => {
              const job = input.jobs.find((j:any) => j.step === step)
              try {
                const value = await dispatch({...input,...job}, coordinator, configured, selected)
                return JSON.parse(value.content)
              } catch (error) { return {step, error:String(error)} }
            }))
            return json(results)
          }
          if (input.action === "dispatch") {
            const configured = settings()
            return dispatch(input, coordinator, configured, routing(configured))
          }
          if (input.action === "stop") {
            const run = engine.control(input,coordinator,"stop",input)
            const pending = run.steps.flatMap(s=>s.attempts.filter(a=>a.status === "running" && a.sessionID))
            const interrupts = await Promise.all(pending.map(async a=>{
              try {
                await ctx.session.interrupt({sessionID:a.sessionID})
                return {sessionID:a.sessionID,requested:true}
              } catch {return {sessionID:a.sessionID,requested:false}}
            }))
            await reconcileStopped(engine.stoppedWorkers(run))
            return json({...engine.control(input,coordinator,"status",input),interrupts})
          }
          if (input.action === "status" || input.action === "report") {
            let run = engine.control(input, coordinator, "status", input)
            if (run.stopped && run.managed && !run.closed && input.action === "status") {
              await reconcileStopped(engine.stoppedWorkers(run))
              run = engine.control(input, coordinator, "status", input)
            }
            const spending = engine.spending(run)
            if (input.action === "status") return json({...run,spending})
            return json({...executionReport(run, input, settings()?.reporting ?? defaultReporting()),spending})
          }
          if (input.action === "close") {
            const run = engine.control(input, coordinator, "status", input)
            if (run.stopped && run.managed && run.epoch === input.epoch && input.evidence?.trim()) {
              await reconcileStopped(engine.stoppedWorkers(run))
            }
          }
          if (input.action === "resume") {
            if (input.previousCoordinator) input = {...input, epoch:await recoverCoordinator(input, input.previousCoordinator, coordinator)}
            const run = engine.control(input, coordinator, "status", input)
            if (run.stopped) throw new Error("Stopped run; use close with evidence to reconcile")
            for (const s of run.steps) {
              const a = s.attempts.at(-1)
              if (a?.status === "starting") {
                // Dispatch records "running" before sending the prompt. A
                // reservation left in "starting" has not received a prompt.
                engine.recoverStart(input, coordinator, s.id, a.number)
              }
              if (a?.status !== "running" || !a.sessionID) continue
              const sessionID = a.sessionID
              if (a.gateClaim) {
                await transaction(() => engine.recoverGate(input, coordinator, sessionID))
                continue
              }
              const info = await getSession(sessionID).catch((error?: {_tag?: string; status?: number}) => {
                if (error?._tag !== "NotFoundError" && error?.status !== 404) throw error
                return undefined
              })
              if (!info) {
                if (run.managed && a.dispatches?.length) engine.observe(sessionID,a.dispatches.at(-1)!.id)
                else engine.finish(sessionID, "failed", "session-missing")
                continue
              }
              if (isBusy(info)) continue
              if (run.managed || info.outcome === "succeeded") await complete(a.sessionID, info)
              if (info.outcome === "interrupted" || info.outcome === "failed")
                engine.finish(a.sessionID,"failed",info.outcome)
            }
          }
          if (input.action === "accept") {
            const run = engine.control(input, coordinator, "status", input)
            const a = run.steps.find(s => s.id === input.step)?.attempts.at(-1)
            if (a?.directory && (a.route.writer || run.managed)) {
              const tree = treeState(a.directory)
              if (tree.dirty || tree.head !== a.head || git(a.directory,"branch","--show-current") !== (a.branch ?? ""))
                throw new Error("Result changed since gate; request rework")
            }
          }
          const configured = ["plan", "rework"].includes(input.action) ? settings() : undefined
          return json(engine.control(input, coordinator, input.action, input, configured))
        },
      })
    },
  }
}
