import { createHash, randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { shellParts } from "../policy.ts"
import { serviceQuery } from "../routine-shell.ts"
import type { AuditEvent } from "./audit-types.ts"
import type { ResolveConnection } from "./connection-hooks.ts"
import { resolveOperation, toolSubjects, type Decision, type Mode, type policyForLaunch } from "./decision.ts"

type Hook = (event: any, policy?: Decision, consumeConfirmation?: (identity?: string | null) => boolean,
  approved?: (identity?: string | null) => void) => Promise<void | boolean>

function invocation(session: string, source: any) {
  if (session && source?.messageID && source.id) return JSON.stringify([session,source.messageID,source.id])
}

function toolDigest(action: string, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  return createHash("sha256").update(JSON.stringify([action,input])).digest("hex")
}

function nativeToolDigest(data: any) {
  if (data.source?.type !== "tool" || data.resources?.length !== 1 ||
      data.resources[0] !== "*") return
  return toolDigest(data.action,data.metadata?.input)
}

function receipt(command: string | string[], cwd: string) {
  return createHash("sha256").update(JSON.stringify([command,cwd])).digest("hex")
}

// An evaluation alone is not consent: OpenCode also evaluates dry checks.
function shellKey(session: string, source: any, input: any) {
  if (!session || !source?.messageID || !source.id || typeof input?.command !== "string") return
  const fields = Object.keys(input).sort().map(key => [key,input[key]])
  return createHash("sha256").update(JSON.stringify([session,source.messageID,source.id,fields])).digest("hex")
}
// A permissive connection does not veto consent for a later YAML ask.
// Connection restrictions (including identity checks) remain independent.
function acceptsSaved(decision: Decision) {
  return decision.trace.every(rule => rule.file || rule.effect === "allow")
}
type Options = ReturnType<typeof policyForLaunch> & {
  main: string
  root: string
  mode: Mode
  night: (sessionID: string) => boolean | Promise<boolean>
  saved?: (action: string, resources: string[]) => Promise<boolean>
  connection?: ResolveConnection
  write: (event: AuditEvent) => unknown
  metadata: (id: string) => Partial<Pick<AuditEvent, "role" | "parent" | "task" | "model">>
  defer: (action: string, resources: string[], session: string, role?: string) => void
}

// Never record argv, resource paths, provider errors or free-form messages.
function operation(action: string, resource?: string) {
  if (action !== "shell") return action
  return /^(?:git (?:status|diff|add|commit|push|pull|tag|log|show)|gh (?:pr|release|run) (?:list|view|create|merge)|npm (?:ci|test|install)|docker compose ps)(?=\s|$)/.exec(resource ?? "")?.[0].replaceAll(" ", ".") ?? "shell"
}

function provenance(decision?: Decision) {
  return (decision?.relatedRules ?? decision?.trace)?.map(({file, group, effect, position, source}) =>
    ({source: file ? "project" : "connection", file:file ?? source, group, effect, position}))
}

export type Monitor = ReturnType<typeof createMonitor>
export function createMonitor(options: Options) {
  const { main, root, layers, mode, connection } = options
  const questions = new Map<string, {row:AuditEvent; shell?:string; project?:string}>()
  const confirmed = new Set<string>()
  const receipts = new Map<string,{command:string; stages?:string}>()
  // Code Mode can ask before execute.before. Each phase consumes the
  // previous one, even on a mismatch, a policy veto or a failed assertion.
  type ProjectCall = {phase:"pending"; request:string; digest:string; identity:string | null} |
    {phase:"evaluated" | "confirmed" | "admitted"; digest:string; identity:string | null}
  const projectCalls = new Map<string, ProjectCall>()
  // Keep tombstones for this monitor's whole lifetime. At capacity, fall
  // back to a fresh assertion rather than allowing old replies to replay.
  const seenRequests = new Set<string>()
  function remember(call: string, state: ProjectCall) {
    if (projectCalls.size >= 512) projectCalls.delete(projectCalls.keys().next().value!)
    projectCalls.set(call,state)
  }
  function finish(event: any) {
    const call = invocation(event.sessionID,event)
    if (call) {
      projectCalls.delete(call)
      receipts.delete(call)
    }
  }
  const warn = () => console.warn("MUAGBA: журнал разрешений неполон")
  function record(row: AuditEvent) {
    try {
      let meta = {}
      try { meta = options.metadata(row.session) } catch { warn() }
      if (options.write({ ...meta, mode, ...row }) === false) warn()
    } catch { warn() }
  }
  function base(event: any, action: string, resource?: string) {
    const source = event.source ?? event
    const session = event.sessionID
    const id = source.id && source.messageID ? `${source.messageID}:${source.id}` : randomUUID()
    return {
      session, attempt: id, operation: operation(action, resource), tool: action,
      ...(event.agent ? {role: event.agent} : {}),
      ...(source.messageID ? {call: `${session}:${source.messageID}`} : {}),
    }
  }
  function before(next: Hook): Hook {
    return async event => {
      const project = invocation(event.sessionID,event)
      if (project && projectCalls.get(project)?.phase === "admitted") projectCalls.delete(project)
      const call = event.tool === "shell" && project
      if (call) receipts.delete(call)
      const row = base(event, event.tool, event.input?.command)
      let result: Decision | undefined
      let stage = "configuration"
      try {
        if (options.invalid) throw new Error("MUAGBA: проверьте настройки разрешений и выполните /reload")
        if (layers) {
          stage = "tool"
          const {action, resources} = toolSubjects(root, main, event)
          const role = event.agent ?? options.metadata(event.sessionID).role
          result = await resolveOperation(layers, action, resources, role, connection, !await options.night(event.sessionID),
            typeof event.input?.workdir === "string" ? resolve(root,event.input.workdir) : root)
          if (result.effect === "deny") {
            stage = "policy"
            throw new Error(`MUAGBA: ${action} запрещено (${result.source}). Ограничение задано политикой. Передайте владельцу источник правила для проверки.`)
          }
          if (!layers.trusted && result.effect === "ask" && result.trace.length &&
              acceptsSaved(result) && !await options.night(event.sessionID) &&
              await options.saved?.(action, resources)) {
            result = {...result, effect:"allow"}
          }
        }
        stage = "guard"
        let approved = false
        let binding: string | null | undefined
        await next(event, result?.trace.length ? result : undefined, identity => {
          if (project && event.tool !== "shell") {
            // The async event stream may deliver the reply during policy checks.
            const state = projectCalls.get(project)
            projectCalls.delete(project)
            return state?.phase === "confirmed" && state.identity === identity &&
              state.digest === toolDigest(event.tool,event.input)
          }
          const key = event.tool === "shell" &&
            shellKey(event.sessionID,event,event.input)
          return !!key && confirmed.delete(key)
        }, identity => { approved = true; binding = identity })
        if (project) projectCalls.delete(project)
        if (approved && project && (binding || binding === null)) {
          const digest = toolDigest(event.tool,event.input)
          if (digest) remember(project,{phase:"admitted",digest,identity:binding})
        }
        // Some SDK paths evaluate shell after execute.before. Bind the
        // completed one-shot assertion to the same call and exact command.
        if (approved && call && typeof event.input?.command === "string") {
          if (receipts.size >= 512) receipts.delete(receipts.keys().next().value!)
          const command = event.input.command
          const cwd = resolve(root,event.input.workdir || ".")
          const stages = layers?.trusted && shellParts(command)
          receipts.set(call,{command:receipt(command,cwd), stages:stages ? receipt(stages,cwd) : undefined})
        }
      } catch (error) {
        if (project) projectCalls.delete(project)
        const deferred = mode === "night" && error instanceof Error && /отложен/.test(error.message)
        record({...row, stage, kind: deferred ? "deferred" : stage === "configuration" ? "error" :
          stage === "policy" ? "decision" : "blocked",
          decision: deferred ? "ask" : "deny", source: stage, rules: provenance(result)})
        throw error
      }
    }
  }
  function evaluate(next: Hook): Hook {
    return async event => {
      const resources: string[] = (event.resources ?? []).map(String)
      const row = base(event, event.action, resources[0])
      const original = event.effect
      const project = invocation(event.sessionID,event.source)
      const state = project ? projectCalls.get(project) : undefined
      if (project && state?.phase === "admitted") projectCalls.delete(project)
      const call = event.action === "shell" && event.source?.type === "tool" && invocation(event.sessionID,event.source)
      const input = event.metadata?.input
      // The native shell assertion can omit input. Only infer the default
      // directory in that case; never reuse an approval from another cwd.
      const cwd = input?.workdir ?? event.metadata?.cwd ?? "."
      const prior = call && receipts.get(call)
      // The scanner may split a pipeline. Require all stages in the same order,
      // the same working directory and, when available, the original input.
      const approved = !!prior && typeof cwd === "string" &&
        (!input || (typeof input.command === "string" && prior.command === receipt(input.command,resolve(root,cwd)))) &&
        ((resources.length === 1 && prior.command === receipt(resources[0],resolve(root,cwd))) ||
          prior.stages === receipt(resources,resolve(root,cwd)))
      if (call) receipts.delete(call)
      let result: Decision | undefined
      let delegated: Decision | undefined
      let source = "opencode"
      let kind: AuditEvent["kind"] = "decision"
      let saved = false
      try {
        if (options.invalid) throw new Error("invalid policy")
        const unattended = await options.night(event.sessionID)
        if (approved && !unattended && original === "ask") {
          event.effect = "allow"
          source = "guard"
        }
        if (layers && original !== "deny" && event.action !== "muagba_project_operation") {
          const role = event.agent ?? options.metadata(event.sessionID).role
          result = await resolveOperation(layers, event.action, resources, role, connection, !unattended,
            typeof cwd === "string" ? resolve(root,cwd) : root)
          // A native ask may be an explicit restriction. Only OpenCode can
          // discharge that request from its own saved permissions.
          if (!result.trace.length) {
            delegated = result
            result = undefined
          }
          if (!layers.trusted && approved && !unattended && result?.effect === "ask" && acceptsSaved(result))
            result = {...result, effect:"allow"}
          if (!layers.trusted && result?.effect === "ask" && original === "allow" && !unattended &&
              acceptsSaved(result) && await options.saved?.(event.action, resources)) {
            saved = true
            result = {...result, effect:"allow"}
          }
          if (result?.effect === "deny") {
            source = "policy"
            event.effect = result.effect
            event.message = `MUAGBA: ${event.action} запрещено политикой (${result.source}). Передайте владельцу источник правила для проверки.`
          }
        }
        const proposed = event.effect
        let binding: string | null | undefined
        const admitted = proposed !== "deny" && await next(event, result, identity => {
          if (call) return approved
          binding = identity
          return state?.phase === "admitted" && state.identity === identity && state.digest === nativeToolDigest(event)
        })
        if (original === "deny" || proposed === "deny") event.effect = "deny"
        else if (!admitted && result?.effect === "ask" && event.effect === "allow") event.effect = "ask"
        if (event.action === "shell" && event.effect === "allow" && resources.some(cmd=>serviceQuery(cmd) === false)) {
          event.effect = unattended ? "deny" : "ask"
          event.message = "MUAGBA: проверьте параметры systemctl и запрошенные свойства службы"
        }
        if (proposed !== event.effect) source = "guard"
        if (unattended && event.effect === "ask" && layers) {
          options.defer(event.action, resources, event.sessionID, event.agent)
          event.effect = "deny"
          kind = "deferred"
        } else if (unattended && event.effect === "deny" && /отлож/i.test(event.message ?? "")) {
          kind = "deferred"
        }
        if (project && event.effect === "ask") {
          projectCalls.delete(project)
          const digest = nativeToolDigest(event)
          if ((binding || binding === null) && digest) remember(project,{phase:"evaluated",digest,identity:binding})
        }
        if (layers?.trusted && event.effect === "ask" && event.metadata)
          event.metadata.required = true
      } catch {
        source = "configuration"
        kind = "error"
        event.effect = "deny"
        event.message = "MUAGBA: ошибка проверки разрешений, доступ закрыт"
      }
      if (project && event.effect === "deny") projectCalls.delete(project)
      const reason = event.effect !== "ask" ? undefined :
        event.action === "muagba_project_operation" ? "project-approval" :
        original === "ask" ? "native-ask" :
        result?.effect === "ask" ? "policy-ask" : "guard-ask"
      if (reason && !event.message) {
        event.message = reason === "native-ask"
          ? "OpenCode запросил подтверждение. Проверьте правила проекта и область ответа «Всегда»."
          : reason === "project-approval"
            ? "MUAGBA: отдельное подтверждение операции проекта. Действует один раз."
            : reason === "policy-ask"
              ? "MUAGBA: подтверждение по правилам доступа. Проверьте /muagba-base/permission-explain."
              : "MUAGBA: требуется дополнительная проверка операции."
      }
      record({...row, kind, source, reason, stage:"evaluate", saved:saved && event.effect === "allow",
        decision:kind === "deferred" ? "ask" : event.effect,
        rules: provenance(result ?? delegated)})
    }
  }
  function observe(event: any) {
    const data = event.data
    if (event.type === "permission.asked") {
      const row: AuditEvent = {...base(data, data.action, data.resources?.[0]), kind:"question",
        request:data.id, at:event.created, id:event.id}
      if (questions.size >= 4096) questions.delete(questions.keys().next().value!)
      const input = data.metadata?.input
      const shell = data.action === "shell" && data.source?.type === "tool" &&
          data.resources?.length === 1 && data.resources[0] === input?.command
        ? shellKey(data.sessionID,data.source,input) : undefined
      const project = data.action === "shell" ? undefined : invocation(data.sessionID,data.source)
      if (data.id) {
        if (seenRequests.has(data.id)) return
        if (seenRequests.size < 65536) seenRequests.add(data.id)
      }
      questions.set(data.id, {row,shell:seenRequests.has(data.id) ? shell : undefined,project})
      if (project) {
        const state = projectCalls.get(project)
        projectCalls.delete(project)
        const digest = nativeToolDigest(data)
        if (state?.phase === "evaluated" && digest === state.digest && seenRequests.has(data.id))
          remember(project,{...state,phase:"pending",request:data.id})
      }
      record(row)
    } else if (event.type === "permission.replied") {
      const pending = questions.get(data.requestID)
      const question = pending?.row
      if (question && question.session !== data.sessionID) return
      questions.delete(data.requestID)
      if (pending?.project) {
        const state = projectCalls.get(pending.project)
        if (state?.phase === "pending" && state.request === data.requestID) {
          projectCalls.delete(pending.project)
          if (data.reply === "once" || data.reply === "always")
            remember(pending.project,{phase:"confirmed",digest:state.digest,identity:state.identity})
        }
      } else if (pending?.shell && data.reply === "once") {
        if (confirmed.size >= 512) confirmed.delete(confirmed.values().next().value!)
        confirmed.add(pending.shell)
      }
      record({operation:"unknown", ...question, kind:"answer", session:data.sessionID,
        request:data.requestID, answer:data.reply, at:event.created, id:event.id})
    }
  }
  function externalRead(path: string, role: string) {
    const decision = layers?.decide("external_directory",path,role)
    return decision?.effect === "allow" && (!!decision.trace.length || layers?.trusted === true)
  }
  return {before, evaluate, observe, finish, connection, externalRead, trusted: layers?.trusted === true}
}
