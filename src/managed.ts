import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomInt } from "node:crypto"
import { planDispatch } from "./branches.ts"
import { prepareLocation } from "./location-policy.ts"
import { orchestration } from "./orchestration.ts"
import { kinds, modelName, normalizeRoutingPolicy, resolvePreset, route, type Policy, type Work } from "./routing.ts"
import { recordGateFailure, runGate, treeState } from "./gate.ts"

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

export function managed(ctx: any, root: string, models: () => Promise<any[]>, rolePolicy = false) {
  const dir = join(root, ".opencode")
  const path = join(dir, "routing.json")
  if (!existsSync(path)) return
  const engine = orchestration(dir)
  const policy = (): Policy => {
    const data = normalizeRoutingPolicy(JSON.parse(readFileSync(path, "utf8")))
    if (!data) throw new Error("Missing routing policy")
    return data
  }
  const projectID = ctx.location.project?.id
  const getSession = async (sessionID: string) => {
    const info = await ctx.session.get({ sessionID })
    if (info.projectID !== projectID) throw new Error("Unexpected project")
    return info
  }
  async function dispatch(input: any, coordinator: string) {
    const parent = await getSession(coordinator)
    if (parent.parentID) throw new Error("Only the primary coordinator can dispatch managed workers")
    const run = engine.control(input, coordinator, "status", input)
    const target = run.steps.find(s => s.id === input.step)
    if (!target || !run.ready.includes(target.id)) throw new Error("Step is not ready")
    const catalog = await models()
    const config = policy()
    const choice = route(config, catalog, target, target.attempts.at(-1)?.reason === "repeated-defect")
    const plan = planDispatch({branch: input.branch, agent: choice.agent, projectDir: root,
      now: Date.now() * 1000 + randomInt(1000)})
    const { branch } = plan
    if (choice.writer && !branch) throw new Error("Writer requires an isolated branch")
    if (branch && (!choice.writer || plan.rules.rules.protected.includes(branch)))
      throw new Error("Expected an unprotected writer branch")
    if (plan.base && !branch?.startsWith("task/")) throw new Error("Writer requires task/<receiver>/<id>")
    const base = git(root, "rev-parse", "--verify", "--end-of-options", `${input.base ?? plan.base ?? "HEAD"}^{commit}`)
    if (plan.base && plan.base !== base) throw new Error("Expected current receiver SHA")
    const {attempt, policyHash} = engine.reserve(input, coordinator, input.step, config, catalog)
    const patch = (changes: Partial<typeof attempt>) =>
      engine.patch(input, coordinator, input.step, attempt.number, changes)
    let prompted = false
    try {
      const {directory} = await ctx.worktree.create({ projectID, name: plan.worktree })
      patch({ directory, branch, policyHash, base })
      if (branch) git(directory, "switch", "-c", branch, base)
      else git(directory, "switch", "--detach", base)
      if (git(directory, "rev-parse", "HEAD") !== base || git(directory, "branch", "--show-current") !== (branch ?? ""))
        throw new Error("Wrong dispatch branch or base")
      const verify = await prepareLocation(ctx, root, directory, choice.agent, undefined, modelName(choice.model))
      const child = await ctx.session.create({
        parentID: coordinator, agent: choice.agent, model: choice.model,
        title: `muagba: ${input.task}/${input.step} #${attempt.number}`,
        permissions: [...(parent.permissions ?? []).filter((rule: any) => !rolePolicy || rule.effect !== "allow"), ...["subagent","muagba_run","muagba_dispatch"].map(action =>
          ({action, resource: "*", effect: "deny"}))],
      })
      const sessionID = child.id
      patch({sessionID})
      await ctx.session.move({sessionID, directory})
      await verify(child, coordinator)
      const actual = await getSession(sessionID)
      if (actual.parentID !== coordinator || actual.agent !== choice.agent ||
          actual.location.directory !== directory || modelName(actual.model) !== modelName(choice.model))
        throw new Error(`Unexpected child settings: ${actual.agent} ${modelName(actual.model)} ${actual.location.directory}`)
      patch({status: "running"})
      prompted = true
      await ctx.session.prompt({sessionID, text: [
        `${input.task}/${input.step}: ${target.title}`, `Base: ${base}`,
        `Risk: ${target.risk.join(", ") || "none"}`, `Resources: ${target.resources?.join(", ") ?? "read only"}`,
        input.prompt, "Return evidence, commit if changed, checks and unresolved blockers.",
      ].join("\n")})
      return json({sessionID, step: target.id, attempt: attempt.number, directory, branch, base, ...choice})
    } catch (error) {
      // A lost prompt acknowledgement does not prove the worker stopped.
      patch(prompted ? {reason: "delivery-uncertain"} : {status: "failed", ended: Date.now(), reason: String(error)})
      throw error
    }
  }
  const verifying = new Set<string>()
  async function complete(sessionID: string, info: any) {
    const worker = engine.worker(sessionID)
    if (!worker) return false
    const {attempt} = worker
    if (attempt.status !== "running" || verifying.has(sessionID)) return true
    if (modelName(info.model) !== modelName(attempt.route.model) ||
        info.location?.directory !== attempt.directory || info.agent !== attempt.route.agent) {
      engine.finish(sessionID, "blocked", "settings-mismatch")
      return true
    }
    if (!attempt.route.writer) {
      engine.finish(sessionID, "checking", "read-only", attempt.base)
      return true
    }
    verifying.add(sessionID)
    try {
      const location = attempt.directory!
      const before = treeState(location)
      const result = await runGate(location, "SubagentStop",
        Math.max(1, Number(process.env.MUAGBA_GATE_TIMEOUT || 1500)) * 1000)
      const failure = result.ok ? undefined : recordGateFailure(root, result)
      const after = treeState(location)
      const branch = git(location, "branch", "--show-current")
      const passed = result.ok && !before.dirty && !after.dirty && after.head === before.head &&
        branch === attempt.branch && after.head !== attempt.base
      const gate = result.timedOut ? "timeout" : !result.ok ? "block" : !passed ? "tree-or-commit" :
        existsSync(join(location, ".opencode", "check.sh")) ? "pass" : "no-check"
      engine.finish(sessionID, passed ? "checking" : "blocked", gate, after.head, failure)
    } finally { verifying.delete(sessionID) }
    return true
  }
  return {
    engine,
    complete,
    register(editor: any) {
      editor.add({
        name: "muagba_route", description: "Preview the managed role, model, variant, preset and reasons without dispatch.",
        input: schema({...work, preset: text}, ["kind","risk"]),
        execute: async ({preset, ...input}: any) => json(route(policy(), await models(), input, false, preset)),
      })
      editor.add({
        name: "muagba_routing",
        description: "List, show or switch named routing presets. use validates every work kind against the live model catalog before an atomic update of .opencode/routing.json.",
        input: schema({action:{type:"string",enum:["list","show","use"]}, name:text}, ["action"]),
        execute: async (input: any) => {
          const current = policy()
          if (input.action === "list") {
            if (current.version === 1) return json({version:1, active:"default",
              presets:[{name:"default", profiles:current.profiles, limits:current.limits}]})
            return json({version:2, active:current.active, presets:Object.entries(current.presets).map(([name,preset]) => ({
              name, description:preset.description, providers:preset.providers, limits:preset.limits, profiles:preset.profiles,
            }))})
          }
          if (input.action === "show") {
            const name = input.name ?? (current.version === 2 ? current.active : "default")
            const {name:selected, preset} = resolvePreset(current, name)
            return json({version:current.version, active:current.version === 2 ? current.active : "default",
              name:selected, description:preset.description, providers:preset.providers,
              limits:preset.limits, profiles:preset.profiles})
          }
          if (input.action !== "use") throw new Error("Unknown routing action")
          if (current.version !== 2) throw new Error("Routing policy has no named presets; convert to version 2")
          if (typeof input.name !== "string" || !input.name) throw new Error("Preset name required")
          if (!current.presets[input.name]) throw new Error(`Unknown routing preset: ${input.name}`)
          const candidate: Policy = {...current, active:input.name}
          const catalog = await models()
          for (const kind of kinds) for (const scenario of [
            {kind, risk:[]}, {kind, risk:["risk"]}, {kind, risk:[], complexity:"high"},
          ] as Work[]) route(candidate, catalog, scenario)
          const raw = JSON.parse(readFileSync(path, "utf8"))
          const tmp = `${path}.${process.pid}.tmp`
          try {
            writeFileSync(tmp, JSON.stringify({...raw, active:input.name}, null, 2) + "\n")
            renameSync(tmp, path)
          } catch (error) {
            rmSync(tmp, {force:true})
            throw error
          }
          return json({version:2, active:input.name, previous:current.active, presets:Object.keys(current.presets)})
        },
      })
      editor.add({
        name: "muagba_run",
        description: "Local assignment plan. plan once with steps; status for ready IDs; advance with jobs for parallel work or dispatch one step with prompt, sources and acceptance criteria. Writers require a fresh branch. Use base to review an exact commit. Accept only checked evidence. No Narta transitions.",
        input: schema({
          ...scope, action: {type:"string", enum:["plan","status","dispatch","advance","pause","resume","accept","rework","close"]},
          jobs: {type:"array",items:schema({step:text, prompt:text, branch:text, base:text},["step","prompt"])},
          steps: {type:"array",items:step}, step:text, prompt:text, branch:text, base:text,
          attempt:{type:"integer",minimum:1}, evidence:text,
          reason:{type:"string",enum:["repeated-defect","correction","infrastructure"]},
        }, ["action",...Object.keys(scope)]),
        execute: async (input: any, context: any) => {
          const coordinator = context.sessionID
          if (input.action === "plan" && (await getSession(coordinator)).parentID)
            throw new Error("Plan in the primary coordinator session")
          if (input.action === "advance") {
            const run = engine.control(input, coordinator, "status", input)
            const ready = run.ready.filter(id => input.jobs?.some((j:any) => j.step === id))
            if (!ready.length) throw new Error("No ready jobs supplied")
            const results = await Promise.all(ready.map(async step => {
              const job = input.jobs.find((j:any) => j.step === step)
              try {
                const value = await dispatch({...input,...job}, coordinator)
                return JSON.parse(value.content)
              } catch (error) { return {step, error:String(error)} }
            }))
            return json(results)
          }
          if (input.action === "dispatch") {
            if (!input.prompt?.trim()) throw new Error("Missing assignment prompt")
            return dispatch(input, context.sessionID)
          }
          if (input.action === "resume") {
            const run = engine.control(input, coordinator, "status", input)
            for (const s of run.steps) {
              const a = s.attempts.at(-1)
              if (a?.status !== "running" || !a.sessionID) continue
              const info = await getSession(a.sessionID)
              if (info.time?.busy && (!info.time.idle || info.time.busy > info.time.idle)) continue
              if (info.outcome === "succeeded") await complete(a.sessionID, info)
              if (info.outcome === "interrupted" || info.outcome === "failed")
                engine.finish(a.sessionID,"failed",info.outcome)
            }
          }
          if (input.action === "accept") {
            const run = engine.control(input, coordinator, "status", input)
            const a = run.steps.find(s => s.id === input.step)?.attempts.at(-1)
            if (a?.directory && a.route.writer) {
              const tree = treeState(a.directory)
              if (tree.dirty || tree.head !== a.head || git(a.directory,"branch","--show-current") !== a.branch)
                throw new Error("Result changed since gate; request rework")
            }
          }
          return json(engine.control(input, context.sessionID, input.action, input))
        },
      })
      editor.add({
        name: "muagba_cost", description: "Recorded usage by task, run, step, attempt, role, model and variant. Optional detail or CSV.",
        input: schema({...scope, from: {type:"integer",description:"Inclusive Unix milliseconds"},
          until:{type:"integer",description:"Exclusive Unix milliseconds"},
          format: {type:"string",enum:["summary","detail","csv"]}}),
        execute: async ({format, ...filter}: any) => {
          const catalog = await models().catch(() => [])
          const prices = new Map(catalog.map(m => [`${m.providerID}/${m.id}`, m.cost] as const))
          return {content:engine.stats(filter, format, prices)}
        },
      })
    },
  }
}
