import { createHash, randomUUID } from "node:crypto"
import { resolve } from "node:path"
import type { AuditEvent } from "./audit-types.ts"
import type { ResolveConnection } from "./connection-hooks.ts"
import { resolveOperation, toolSubjects, type Decision, type Mode, type policyForLaunch } from "./decision.ts"

type Hook = (event: any, policy?: Decision, consumeConfirmation?: () => boolean, approved?: () => void) => Promise<void>

function invocation(session: string, source: any) {
  if (session && source?.messageID && source.id) return JSON.stringify([session,source.messageID,source.id])
}

function receipt(command: string, cwd: string) {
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
  projectMode: boolean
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
  return decision?.trace.map(({file, group, effect, position, source}) =>
    ({source: file ? "project" : "connection", file:file ?? source, group, effect, position}))
}

export type Monitor = ReturnType<typeof createMonitor>
export function createMonitor(options: Options) {
  const { main, root, layers, mode, connection } = options
  const questions = new Map<string, {row:AuditEvent; shell?:string}>()
  const confirmed = new Set<string>()
  const receipts = new Map<string,string>()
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
      const call = !options.projectMode && event.tool === "shell" && invocation(event.sessionID,event)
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
          result = await resolveOperation(layers, action, resources, role, connection)
          if (result.effect === "deny") {
            stage = "policy"
            throw new Error(`MUAGBA: ${action} запрещено (${result.source})`)
          }
          if (options.projectMode && result.effect === "ask" && result.trace.length &&
              acceptsSaved(result) && !await options.night(event.sessionID) &&
              await options.saved?.(action, resources)) {
            result = {...result, effect:"allow"}
          }
        }
        stage = "guard"
        let approved = false
        await next(event, result?.trace.length ? result : undefined, () => {
          const key = !options.projectMode && event.tool === "shell" &&
            shellKey(event.sessionID,event,event.input)
          return !!key && confirmed.delete(key)
        }, () => { approved = true })
        // Some SDK paths evaluate shell after execute.before. Bind the
        // completed one-shot assertion to the same call and exact command.
        if (approved && call && typeof event.input?.command === "string") {
          if (receipts.size >= 512) receipts.delete(receipts.keys().next().value!)
          receipts.set(call,receipt(event.input.command,resolve(root,event.input.workdir || ".")))
        }
      } catch (error) {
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
      const call = event.action === "shell" && event.source?.type === "tool" && invocation(event.sessionID,event.source)
      const input = event.metadata?.input
      // The native shell assertion can omit input. Only infer the default
      // directory in that case; never reuse an approval from another cwd.
      const cwd = input?.workdir ?? event.metadata?.cwd ?? "."
      const approved = call && resources.length === 1 && typeof cwd === "string" &&
        (!input || input.command === resources[0]) &&
        receipts.get(call) === receipt(resources[0],resolve(root,cwd))
      if (call) receipts.delete(call)
      let result: Decision | undefined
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
          result = await resolveOperation(layers, event.action, resources, role, connection)
          // A native ask may be an explicit restriction. Only OpenCode can
          // discharge that request from its own saved permissions.
          if (options.projectMode && !result.trace.length) result = undefined
          if (approved && !unattended && result?.effect === "ask" && acceptsSaved(result))
            result = {...result, effect:"allow"}
          if (result?.effect === "ask" && original === "allow" && !unattended &&
              acceptsSaved(result) && await options.saved?.(event.action, resources)) {
            saved = true
            result = {...result, effect:"allow"}
          }
          if (result && result.effect !== "allow" && !(options.projectMode && result.effect === "ask")) {
            source = "policy"
            event.effect = result.effect
            event.message = `MUAGBA: ${result.source}`
          }
        }
        const proposed = event.effect
        if (proposed !== "deny") await next(event, result)
        if (original === "deny" || proposed === "deny") event.effect = "deny"
        else if (!options.projectMode && result?.effect === "ask" && event.effect === "allow") event.effect = "ask"
        if (proposed !== event.effect) source = "guard"
        if (unattended && event.effect === "ask" && layers) {
          options.defer(event.action, resources, event.sessionID, event.agent)
          event.effect = "deny"
          kind = "deferred"
        } else if (unattended && event.effect === "deny" && /отлож/i.test(event.message ?? "")) {
          kind = "deferred"
        }
      } catch {
        source = "configuration"
        kind = "error"
        event.effect = "deny"
        event.message = "MUAGBA: ошибка проверки разрешений, доступ закрыт"
      }
      record({...row, kind, source, stage:"evaluate", saved:saved && event.effect === "allow",
        decision:kind === "deferred" ? "ask" : event.effect,
        rules: provenance(result)})
    }
  }
  function observe(event: any) {
    const data = event.data
    if (event.type === "permission.asked") {
      const row: AuditEvent = {...base(data, data.action, data.resources?.[0]), kind:"question",
        request:data.id, at:event.created, id:event.id}
      if (questions.size >= 4096) questions.delete(questions.keys().next().value!)
      const input = data.metadata?.input
      const shell = !options.projectMode && data.action === "shell" && data.source?.type === "tool" &&
          data.resources?.length === 1 && data.resources[0] === input?.command
        ? shellKey(data.sessionID,data.source,input) : undefined
      questions.set(data.id, {row,shell})
      record(row)
    } else if (event.type === "permission.replied") {
      const pending = questions.get(data.requestID)
      const question = pending?.row
      if (question && question.session !== data.sessionID) return
      questions.delete(data.requestID)
      if (pending?.shell && data.reply === "once") {
        if (confirmed.size >= 512) confirmed.delete(confirmed.values().next().value!)
        confirmed.add(pending.shell)
      }
      record({operation:"unknown", ...question, kind:"answer", session:data.sessionID,
        request:data.requestID, answer:data.reply, at:event.created, id:event.id})
    }
  }
  return {before, evaluate, observe}
}
