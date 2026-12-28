import { guardsOff } from "./config.ts"
import { guardShell, policyHook } from "./permissions/guard-control.ts"
import { execFileSync } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { runScript, type RunOptions } from "./adapter.ts"
import { evaluateBranchPolicy, mentionsPublication, shellParts } from "./policy.ts"
import { isRoutineShell } from "./routine-shell.ts"
import { nightDenied, nightPolicyFiles } from "./night.ts"
import type { ResolveConnection } from "./permissions/connection-hooks.ts"
import type { Decision } from "./permissions/decision.ts"
import { connectionPolicyDir, installedPolicyDir, legacyMcpPolicyDir } from "./permissions/connection-rules.ts"
import { fallback, localTools, managed, tools } from "./permissions/project-defaults.ts"
import type { IsNight, ProfileEffect } from "./permissions/launch-profile.ts"
import {
  fileOperations, isInside, permissionsFile, projectRuleEffect, protectedPathFile, protectedPaths,
  scopedPath, userFileInstruction, type ProjectPermissions,
} from "./project-permissions.ts"

const approval = "muagba_project_operation"

function defaultEffect(tool: string, resources: string[], isNight: boolean) {
  if (localTools.has(tool)) return fallback.local
  if (tools.ownLinkedTreeWithoutForce.includes(tool)) return fallback.ownLinkedTreeWithoutForce
  if (!isNight && tool === "shell" && resources.length === 1 &&
      shellParts(resources[0])?.length === 1 && isRoutineShell(resources[0], true)) return fallback.routineDay
  return fallback.unmatched
}

const key = (session: string, call: { id?: string; messageID?: string }) =>
  JSON.stringify([session, call.messageID, call.id])

function shellRequest(resources: string[]) {
  const raw = [...new Set(resources.map(resource => resource.trim()))]
  const parsed = raw.map(shellParts)
  const stages = [...new Set(parsed.flatMap(parts => parts ?? []))]
  return {subjects: [...new Set([...raw, ...stages])], stages,
    complete: parsed.length > 0 && parsed.every(parts => parts !== null)}
}

export async function registerProjectPermissions(ctx: any, options: {
  root: string
  main: string
  pluginRoot: string
  policy: ProjectPermissions
  night: IsNight
  profile?: ProfileEffect
  connection?: ResolveConnection
  monitor?: import("./permissions/monitor.ts").Monitor
  defer: (tool: string, resources: string[], sessionID: string, role?: string) => void
}) {
  const { root, main, pluginRoot, policy, night, profile, connection, defer } = options
  const branchChecker = join(pluginRoot, "scripts", "branch_policy.py")
  const admitted = new Map<string, true | ReadonlySet<string>>()
  const instructions = new Map<string, NonNullable<ReturnType<typeof userFileInstruction>>>()
  const protectedFiles = protectedPaths(root, main)
  const common = root === main ? undefined : join(main, ".git")
  // Policy inputs themselves are always owner-only, independent of additional managed paths.
  const settings = [permissionsFile, protectedPathFile, ...managed.files,
    ...(common ? managed.linkedFiles : managed.mainFiles)].map(path => join(root, path))
  const settingsDirs = [connectionPolicyDir, legacyMcpPolicyDir, installedPolicyDir,
    ...managed.directories].map(path => join(root, path))
  const managedSettings = (path: string) => settings.includes(path) || settingsDirs.some(dir => isInside(dir, path))
  const deny = (reason: string): never => { throw new Error(`MUAGBA: ${reason}`) }
  const nightFiles = nightPolicyFiles(pluginRoot, main, root)
  function resolveSubject(tool: string, resources: string[], explicit: ReturnType<typeof projectRuleEffect>,
      integration: Awaited<ReturnType<ResolveConnection>>) {
    if (explicit === "deny") return "deny"
    const restricted = profile?.(tool, resources)?.effect
    if (restricted === "deny") return restricted
    if (integration?.effect === "deny") return "deny"
    if (explicit === "ask" || restricted === "ask" ||
        (integration?.effect === "ask" && integration.authoritative)) return "ask"
    return explicit ?? integration?.effect
  }
  async function resolveShell(tool: string, resources: string[], fallback: "allow" | "ask", isNight: boolean) {
    const projectRule = projectRuleEffect(policy, tool)

    const {subjects, stages, complete} = shellRequest(resources)
    if (projectRule === "deny" || (isNight && nightDenied(subjects, tool, nightFiles))) return "deny"
    const decisions = await Promise.all((subjects.length ? subjects : ["*"]).map(async subject =>
      [subject, resolveSubject(tool, [subject], projectRuleEffect(policy, tool, subject),
        await connection?.(tool,[subject]))] as const))
    if (decisions.some(([, effect]) => effect === "deny")) return "deny"
    if (projectRule === "ask" || decisions.some(([, effect]) => effect === "ask")) return "ask"
    // Rules for the unsplit command can restrict it, but only decisions for
    // individual, reliably identified stages can authorize the entire call.
    const bySubject = new Map(decisions)
    return complete && stages.every(stage => (bySubject.get(stage) ?? fallback) === "allow") ? "allow" : "ask"
  }
  const toolKey = (sessionID: string, call: Parameters<typeof key>[1], tool: string) =>
    JSON.stringify([key(sessionID, call), tool])
  const external = (tool: string) => !localTools.has(tool) && tool !== "shell"
  // The guard can omit ordinary layer matches. Read the underlying connection
  // for consent, not the policy file name or the saved expected fingerprint.
  const resolveBinding = options.monitor?.connection ?? connection
  async function resolveEffect(tool: string, resources: string[], fallback: "allow" | "ask", isNight: boolean) {
    if (tool === "shell") return {effect:await resolveShell(tool,resources,fallback,isNight)}
    const explicit = projectRuleEffect(policy,tool)
    if (explicit === "deny") return {effect:explicit}
    const guard = await connection?.(tool,resources)
    const effect = resolveSubject(tool,resources,explicit,guard) ?? fallback
    if (effect === "deny" || !external(tool)) return {effect}
    const current = resolveBinding === connection || (guard && "identity" in guard && guard.identity)
      ? guard : await resolveBinding?.(tool,resources)
    if (!current) return {effect}
    const identity = "identity" in current && typeof current.identity === "string" ? current.identity : undefined
    return {effect, binding:{identity, source:current.source, effect:current.effect}}
  }
  // Extra runtimes are provisioned by the OpenCode service owner, never by
  // a task checkout. This is for installed tools and dependencies, not credentials.
  const runtimePaths: unknown = JSON.parse(process.env.MUAGBA_SANDBOX_READONLY ?? "[]")
  if (!Array.isArray(runtimePaths) || runtimePaths.some(path => typeof path !== "string" ||
      !isAbsolute(path) || realpathSync(path) !== path || !statSync(path).isDirectory() ||
      isInside(path, root) || isInside(path, main) || isInside(root, path)))
    deny("проверьте MUAGBA_SANDBOX_READONLY в окружении сервиса")

  await ctx.session.hook("prompt", async (event: any) => {
    if (guardsOff(root)) return
    const instruction = userFileInstruction(root, event.prompt.text ?? "")
    if (!instruction) return
    // Dispatch, subagent and managed-run prompts enter child sessions through
    // this same API. A child prompt cannot be a grant from the operator.
    const session = await ctx.session.get({ sessionID: event.sessionID })
    if (session.parentID || session.location?.directory !== root || await night(event.sessionID)) return
    for (const path of [instruction.path, instruction.to]) {
      if (path && managedSettings(path)) deny("настройки политики меняет владелец")
    }
    instructions.set(event.sessionID, instruction)
  })

  const before = async (event: any, layer?: Decision, confirmed?: (identity?: string) => boolean,
      approved?: (identity?: string) => void) => {
    const { tool, sessionID, input = {} } = event
    const isNight = await night(sessionID)
    if (tools.coordinatorOnly.includes(tool))
      deny("рабочий каталог назначения меняет координатор")
    if (tools.ownLinkedTreeWithoutForce.includes(tool) &&
        (root === main || input.directory !== root || input.force))
      deny("можно удалить только своё дерево без принудительного удаления")
    const command = tool === "shell" ? String(input.command ?? "").trim() : undefined
    const cwd = command === undefined ? undefined : scopedPath(root, input.workdir ?? root)
    if (tools.reads.includes(tool)) scopedPath(root, input.path ?? input.filePath ?? root)

    let consumed: ReturnType<typeof userFileInstruction>
    if (tools.writes.includes(tool)) {
      const operations = fileOperations(tool, input).map(operation => ({
        ...operation, path: scopedPath(root, operation.path),
        ...(operation.to === undefined ? {} : { to: scopedPath(root, operation.to) }),
      }))
      const touched = operations.filter(operation => {
        const paths = operation.to === undefined ? [operation.path] : [operation.path, operation.to]
        if (paths.some(managedSettings)) deny("настройки политики меняет владелец")
        return paths.some(path => protectedFiles.some(file => isInside(path, file)))
      })
      if (touched.length) {
        const instruction = instructions.get(sessionID)
        const [operation] = touched
        if (!instruction || operations.length !== 1 || instruction.kind !== operation.kind ||
            instruction.path !== operation.path || instruction.to !== operation.to)
          deny(`для операции над защищённым файлом требуется прямое указание пользователя: ${operation.path}`)
        consumed = instruction
      }
    }
    const resource = command ?? tool
    const base = layer?.effect === "allow" ? "allow" : defaultEffect(tool, [resource], isNight)
    const {effect:resolved,binding:original} = await resolveEffect(tool, [resource], base, isNight)
    let effect = layer?.effect === "ask" && resolved !== "deny" ? "ask" : resolved
    if (effect === "deny") deny(`запрещено проектным правилом для ${tool}`)
    if (command !== undefined && cwd !== undefined && mentionsPublication(command)) {
      // Check the whole shell input before the call can be prompted or admitted.
      // Combine restrictions before prompting; checker allow cannot grant access.
      const branch = await evaluateBranchPolicy(branchChecker, [command], { cwd, command })
      if (branch?.decision === "deny") deny(`branch_policy: ${branch.reason}`)
      if (branch?.decision === "ask") effect = "ask"
    }
    if (effect === "ask") {
      if (isNight) {
        defer(tool, [resource], sessionID, event.agent)
        deny(`действие ${tool} отложено до утра`)
      }
      if (!external(tool) || !confirmed?.(original?.identity)) await ctx.permission.assert({
        sessionID, agent: event.agent, source: { type: "tool", id: event.id, messageID: event.messageID },
        action: approval, resources: [resource], save: [],
      })
      if (external(tool)) {
        const {effect:latest,binding:current} = await resolveEffect(tool,[resource],base,isNight)
        if (current?.identity !== original?.identity || current?.source !== original?.source ||
            current?.effect !== original?.effect || latest === "deny")
          deny("подключение изменилось во время подтверждения, повторите вызов")
      }
    }
    if (consumed) {
      if (instructions.get(sessionID) !== consumed) deny("указание пользователя уже использовано")
      instructions.delete(sessionID)
    }
    if (event.id && event.messageID) {
      const call = toolKey(sessionID, event, tool)
      if (effect === "ask" && external(tool)) approved?.(original?.identity)
      else if (effect === "ask") admitted.set(call, tool === "shell" ? new Set(shellRequest([resource]).subjects) : true)
      else admitted.delete(call)
    }
  }
  await ctx.tool.hook("execute.before", policyHook(root, options.monitor?.before(before) ?? before))

  await ctx.tool.hook("execute.after", (event: any) => {
    options.monitor?.finish(event)
    admitted.delete(toolKey(event.sessionID, event, event.tool))
  })
  const evaluate = async (event: any, layer?: Decision, confirmed?: (identity?: string) => boolean) => {
    if (event.effect === "deny") return
    const isNight = await night(event.sessionID)
    const resources: string[] = (event.resources ?? []).map(String)
    if (event.action === approval) {
      event.effect = isNight ? "deny" : "ask"
      return
    }
    const source = event.source?.id && event.source.messageID ? event.source : undefined
    const approvedHere = (tool: string) => {
      const receipt = source && admitted.get(toolKey(event.sessionID, source, tool))
      return tool === "shell"
        ? receipt && receipt !== true && resources.length > 0 && resources.every(resource => receipt.has(resource.trim()))
        : receipt === true
    }
    const base = layer?.effect === "allow" ? "allow" : defaultEffect(event.action, resources, isNight)
    const {effect:decision,binding} = await resolveEffect(event.action, resources, base, isNight)
    const approved = external(event.action) ? confirmed?.(binding?.identity) :
      approvedHere(event.action) || (event.action === "edit" && tools.writes.some(approvedHere))
    if (decision === "deny") {
      event.effect = "deny"
      event.message = `MUAGBA: запрещено для ${event.action} политикой проекта или запуска`
      return
    }
    // OpenCode's hook does not expose native-rule provenance. Never treat its
    // `ask` as MUAGBA's fallback, even when a nested operation was admitted.
    if ((decision === "ask" || layer?.effect === "ask") && (!approved || isNight)) event.effect = "ask"
    if (event.effect === "ask" && isNight) {
      defer(event.action, resources, event.sessionID, event.agent)
      event.effect = "deny"
      event.message = `MUAGBA: действие ${event.action} отложено до утра`
    }
  }
  await ctx.permission.hook("evaluate", policyHook(root, options.monitor?.evaluate(evaluate) ?? evaluate))

  const launcher = join(pluginRoot, "scripts", "project-sandbox.py")
  const sandboxEnvironment = (directory: string, shell: string) => {
    const cwd = scopedPath(root, directory)
    if (realpathSync(cwd) !== cwd) deny("невозможно подтвердить рабочий каталог")
    if (common) {
      const detected = execFileSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        { encoding: "utf8", timeout: 3000 }).trimEnd()
      if (detected !== common) deny("Git-дерево изменилось")
    }
    return {
      MUAGBA_SANDBOX_ROOT: root,
      MUAGBA_SANDBOX_SHELL: shell,
      MUAGBA_SANDBOX_READONLY: JSON.stringify(runtimePaths),
      MUAGBA_SANDBOX_RUNTIME_PATHS: JSON.stringify(settingsDirs.filter(existsSync)),
      MUAGBA_SANDBOX_PROTECTED: JSON.stringify([...new Set([...protectedFiles, ...settings.filter(existsSync)])]),
      MUAGBA_SANDBOX_GIT_COMMON: common,
    }
  }
  await ctx.shell.hook("create.before", (event: any) => {
    if (guardShell(event, root, pluginRoot)) return
    if (guardsOff(root)) return
    Object.assign(event.env, sandboxEnvironment(event.cwd, event.shell))
    event.shell = launcher
  })
  return (script: string, options: RunOptions) => guardsOff(root) ? runScript(script, options) : runScript(launcher, {
    ...options, args: [script, ...(options.args ?? [])],
    env: { ...options.env, ...sandboxEnvironment(options.cwd, "/bin/bash") },
  })
}
