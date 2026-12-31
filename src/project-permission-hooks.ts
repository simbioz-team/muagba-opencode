import { guardsOff } from "./config.ts"
import { readPermissionRules } from "./permissions-config.ts"
import { readSafe } from "./configuration/update-store.ts"
import { literalSearch, policyHook } from "./permissions/guard-control.ts"
import { isAbsolute, join, resolve } from "node:path"
import { evaluateBranchPolicy, mentionsPublication, requiresBranchPolicy, shellParts, shellRule, timeoutCommand } from "./policy.ts"
import { isRoutineShell } from "./routine-shell.ts"
import { nightAllowed, nightDenied, nightPolicyFiles } from "./night.ts"
import type { ResolveConnection } from "./permissions/connection-hooks.ts"
import { buildStages, fileListStages, literalProgram, type Decision } from "./permissions/decision.ts"
import { connectionPolicyDir, installedPolicyDir, legacyMcpPolicyDir } from "./permissions/connection-rules.ts"
import { deferAtNight, fallback, localTools, managed, tools } from "./permissions/project-defaults.ts"
import { profileEffect, type ProjectPolicy } from "./permissions/project-policy.ts"
import { checkCommand, launcher as checkLauncher, verifyInvocation } from "./permissions.ts"
import { secretRead } from "./permissions/legacy/settings.ts"
import type { operationChecks } from "./permissions/operation-checks.ts"
import type { IsNight, ProfileEffect } from "./permissions/launch-profile.ts"
import {
  canonicalPath, fileOperations, isInside, permissionsFile, projectRuleEffect, protectedPathFile, protectedPaths,
  scopedPath, userFileInstruction,
} from "./project-permissions.ts"

const approval = "muagba_project_operation"
const bashApproval = "muagba_bash_operation"

function defaultEffect(tool: string, resources: string[], isNight: boolean) {
  if (localTools.has(tool)) return fallback.local
  if (tools.ownLinkedTreeWithoutForce.includes(tool)) return fallback.ownLinkedTreeWithoutForce
  if (!isNight && tool === "shell" && resources.length === 1 &&
      shellParts(resources[0])?.length === 1 && isRoutineShell(resources[0], true)) return fallback.routineDay
  return fallback.unmatched
}

const key = (session: string, call: { id?: string; messageID?: string }) =>
  JSON.stringify([session, call.messageID, call.id])

function shellRequest(resources: string[], programs = false) {
  const raw = [...new Set(resources.map(resource => resource.trim()))]
  const parsed = raw.map(command => shellParts(command) ?? (programs ? buildStages(command) : null))
  const stages = [...new Set(parsed.flatMap(parts => parts ?? []))]
  return {subjects: [...new Set([...raw, ...stages])], stages,
    complete: parsed.length > 0 && parsed.every(parts => parts !== null)}
}

// A literal search expression containing "push" is data. Limit this exception
// to the fallback prompt: the full command still goes through branch_guard.
function publicationCandidate(command: string) {
  if (!mentionsPublication(command)) return false
  const publications = shellParts(command)?.filter(mentionsPublication)
  if (publications?.length && publications.every(stage => /^gh pr create (?:--help|-h)$/.test(stage))) return false
  const search = literalSearch(command)
  return !search || !mentionsPublication(search)
}

export async function registerProjectPermissions(ctx: any, options: {
  root: string
  main: string
  pluginRoot: string
  policy: ProjectPolicy
  checks?: ReturnType<typeof operationChecks>
  nativeShellAssertion?: boolean
  template?: readonly import("./permissions.ts").Rule[]
  night: IsNight
  profile?: ProfileEffect
  connection?: ResolveConnection
  monitor?: import("./permissions/monitor.ts").Monitor
  defer: (tool: string, resources: string[], sessionID: string, role?: string) => void
}) {
  const { root, main, pluginRoot, policy, night, profile, connection, defer } = options
  const trusted = options.monitor?.trusted === true
  const shellTemplate = options.template?.filter(rule => rule.action === "shell")
  // Old checkouts can still have OpenCode's blanket allow. Keep their
  // conservative fallback until the owner installs the native ask policy.
  const nativeDefault = options.nativeShellAssertion && !policy.grants &&
    readPermissionRules(readSafe(root,"opencode.jsonc") ?? "{}")
      ?.findLast(rule => rule.action === "*" && rule.resource === "*")?.effect === "ask"
  const branchChecker = join(pluginRoot, "scripts", "branch_policy.py")
  async function needsBranchCheck(resources:string[]) {
    for (const command of resources) {
      if (publicationCandidate(command) && (!trusted || await requiresBranchPolicy(branchChecker,command,root)))
        return true
    }
    return false
  }
  const admitted = new Map<string, true | ReadonlySet<string>>()
  const automations = new Set<string>()
  const instructions = new Map<string, NonNullable<ReturnType<typeof userFileInstruction>>>()
  const protectedFiles = protectedPaths(root, main)
  // Policy inputs themselves are always owner-only, independent of additional managed paths.
  const settings = [permissionsFile, protectedPathFile, ...managed.files,
    ...(root !== main ? managed.linkedFiles : managed.mainFiles)].map(path => join(root, path))
  const settingsDirs = [connectionPolicyDir, legacyMcpPolicyDir, installedPolicyDir,
    ...managed.directories].map(path => join(root, path))
  const managedSettings = (path: string) => settings.includes(path) || settingsDirs.some(dir => isInside(dir, path))
  const deny = (reason: string): never => { throw new Error(`MUAGBA: ${reason}`) }
  const nightFiles = nightPolicyFiles(pluginRoot, main, root)
  function roleFallback(role: string, tool: string, resources: string[], isNight: boolean, cwd = root) {
    const grant = profileEffect(policy,role,tool,resources,root,isNight,cwd)
    if (!grant && !isNight && role === "build" && tool === "muagba_setup_configuration") return "allow"
    if (grant || !isNight || !process.env.MUAGBA_NIGHT_APPROVED) return grant
    // A prepared approval only supplies the fallback; explicit restrictions
    // from OpenCode, the project, connections and publication still win.
    if (nightAllowed(tool,resources,process.env.MUAGBA_NIGHT_APPROVED,role)) return "allow"
  }
  function baseEffect(tool:string, resources:string[], isNight:boolean, grant: "allow" | undefined, layer?:Decision) {
    if (layer?.effect === "allow" || grant === "allow") return "allow"
    // A generic routine default must not re-grant an operation that failed
    // the profile's role, argument or working-directory check.
    if (policy.grants && tool === "shell") return "ask"
    if (trusted) return "allow"
    if (nativeDefault && !isNight && !layer && tool !== "shell") return "allow"
    return defaultEffect(tool,resources,isNight)
  }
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
  async function resolveShell(tool: string, resources: string[], fallback: "allow" | "ask", isNight: boolean, agent?:string) {
    const projectRule = projectRuleEffect(policy, tool)

    const {subjects, stages, complete} = shellRequest(resources, !isNight && agent === "build" && fallback === "allow")
    if (projectRule === "deny" || (isNight && nightDenied(subjects, tool, nightFiles))) return "deny"
    const decisions = await Promise.all((subjects.length ? subjects : ["*"]).map(async subject =>
      [subject, resolveSubject(tool, [subject], projectRuleEffect(policy, tool, subject),
        await connection?.(tool,[subject]))] as const))
    if (decisions.some(([, effect]) => effect === "deny")) return "deny"
    if (projectRule === "ask" || decisions.some(([, effect]) => effect === "ask")) return "ask"
    // A quoted variable argument does not introduce another shell stage.
    // Match the original spelling above; never substitute a command name,
    // unquoted expansion or command substitution when checking the syntax.
    if (!complete && trusted && !policy.grants && !isNight && resources.length === 1 &&
        /^[\w./-]+(?: +(?:[\w./%-]+|"[\w./% -]*"|"\$[A-Za-z_]\w*(?:\/[\w./-]+)?"))+$/.test(resources[0]) &&
        !await needsBranchCheck(resources)) return "allow"
    // Rules for the unsplit command can restrict it, but only decisions for
    // individual, reliably identified stages can authorize the entire call.
    const bySubject = new Map(decisions)
    // Let OpenCode scan opaque inputs only in the absence of project shell
    // restrictions. A separate branch or Bash veto is still checked below.
    if (!complete && !policy.ask.length && !policy.deny.length) {
      if (trusted && !policy.grants && !isNight && resources.length === 1 && literalProgram(resources[0],true))
        return "allow"
      if ((trusted && !policy.grants || nativeDefault && !isNight) && !await needsBranchCheck(resources)) return "allow"
    }
    return complete && stages.every(stage => {
      const decision = bySubject.get(stage)
      if (decision) return decision === "allow"
      if (fallback === "allow") return true
      // Only a specific, installed shell grant can fill a daytime gap.
      // The global OpenCode wildcard is not a grant for unknown programs.
      const rule = shellTemplate && shellRule(stage,shellTemplate)
      if (nativeDefault && !isNight && !publicationCandidate(stage) && (!rule || rule.effect === "ask"))
        return true // Preserve OpenCode's own decision, including saved approvals.
      return agent === "build" && !isNight && !policy.grants && !!rule && rule.resource !== "*" && rule.effect === "allow"
    }) ? "allow" : "ask"
  }
  const toolKey = (sessionID: string, call: Parameters<typeof key>[1], tool: string) =>
    JSON.stringify([key(sessionID, call), tool])
  const external = (tool: string) => !localTools.has(tool) && tool !== "shell"
  // No connection is distinct from a connection whose identity is unknown.
  // Only the former can use a call-scoped receipt without a fingerprint.
  const consentKey = (binding?: {identity?:string}) =>
    binding ? binding.identity : trusted ? null : undefined
  // The guard can omit ordinary layer matches. Read the underlying connection
  // for consent, not the policy file name or the saved expected fingerprint.
  const resolveBinding = options.monitor?.connection ?? connection
  async function resolveEffect(tool: string, resources: string[], fallback: "allow" | "ask", isNight: boolean, agent?:string) {
    if (tool === "shell") return {effect:await resolveShell(tool,resources,fallback,isNight,agent)}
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

  const before = async (event: any, layer?: Decision, confirmed?: (identity?: string | null) => boolean,
      approved?: (identity?: string | null) => void) => {
    const { tool, sessionID, input = {} } = event
    const isNight = await night(sessionID)
    if (isNight && deferAtNight.has(tool)) {
      defer(tool,[],sessionID,event.agent)
      deny(`действие ${tool} отложено до утра`)
    }
    if (tools.coordinatorOnly.includes(tool))
      deny("рабочий каталог назначения меняет координатор")
    if (tools.ownLinkedTreeWithoutForce.includes(tool) &&
        (root === main || input.directory !== root || input.force))
      deny("можно удалить только своё дерево без принудительного удаления")
    const command = tool === "shell" ? String(input.command ?? "").trim() : undefined
    const cwd = command === undefined ? undefined : scopedPath(root, input.workdir ?? root)
    if (command && cwd && policy.grants) {
      const checked = timeoutCommand(command) ?? command
      verifyInvocation(policy.grants,checked,root,cwd)
      if (policy.grants.profiles.some(p => p.checks?.includes(checked) ||
          (p.checkArgs && checked.startsWith(checkLauncher+" "))) &&
          !checkCommand(policy.grants,event.agent,checked,root,cwd)) deny("проверка недоступна для роли или дерева")
    }
    if (tools.reads.includes(tool)) {
      const path = input.path ?? input.filePath ?? root
      const absolute = typeof path === "string" ? resolve(root,path) : root
      if (!isInside(root,absolute) && !isNight && (trusted || event.agent === "build") &&
          options.monitor?.externalRead(absolute,event.agent)) {
        if (secretRead(absolute.replaceAll("\\","/"))) deny("защита секретов")
        const original = isAbsolute(path) ? path : `${root}/${path}`
        if (canonicalPath(absolute) !== absolute || canonicalPath(original) !== absolute)
          deny("неоднозначный путь чтения")
      } else scopedPath(root,path)
    }

    let consumed: ReturnType<typeof userFileInstruction>
    if (tools.writes.includes(tool)) {
      const operations = fileOperations(tool, input).map(operation => ({
        ...operation, path: scopedPath(root, operation.path),
        ...(operation.to === undefined ? {} : { to: scopedPath(root, operation.to) }),
      }))
      for (const operation of operations) {
        await options.checks?.file(operation.path)
        if (operation.to) await options.checks?.file(operation.to)
      }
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
    const target = command ?? input.path ?? input.filePath ?? input.name ?? tool
    const grant = roleFallback(event.agent,tools.writes.includes(tool) ? "edit" : tool,[target],isNight,cwd)
    if (grant === "deny") return deny(`действие запрещено для роли ${event.agent}: роль работает только на чтение. Передайте изменение исполнителю через координатора.`)
    const base = baseEffect(tool,[resource],isNight,grant,layer)
    const {effect:resolved,binding:original} = await resolveEffect(tool, [resource], base, isNight,event.agent)
    let effect = layer?.effect === "ask" && resolved !== "deny" ? "ask" : resolved
    if (effect === "deny") deny(`запрещено проектным правилом для ${tool}. Проверьте /muagba-base/permission-explain и передайте владельцу запрос на изменение правила.`)
    if (command !== undefined && cwd !== undefined && mentionsPublication(command)) {
      // Check the whole shell input before the call can be prompted or admitted.
      // Combine restrictions before prompting; checker allow cannot grant access.
      const branch = await evaluateBranchPolicy(branchChecker, [command], { cwd, command })
      if (branch?.decision === "deny") deny(`branch_policy: ${branch.reason}`)
      if (branch?.decision === "ask" || (!branch && /^git\s+push\b/.test(command))) effect = "ask"
    }
    const bashQuestion = command && cwd && await options.checks?.shell(command,cwd,
      async () => !!(await ctx.session.get({sessionID})).parentID)
    if (bashQuestion) effect = "ask"
    if (effect === "ask") {
      if (isNight) {
        defer(tool, [resource], sessionID, event.agent)
        deny(`действие ${tool} отложено до утра`)
      }
      // OpenCode supplies its own save patterns for the native shell assertion.
      // Only simple YAML or template questions may wait for that assertion.
      const nativeAsk = command && options.template && shellRule(command,[...options.template])?.effect === "ask"
      if (!trusted && options.nativeShellAssertion && command && !bashQuestion && (layer?.effect === "ask" || nativeAsk) &&
          !mentionsPublication(command) && (shellParts(command)?.length === 1 ||
            (nativeDefault && options.monitor && event.agent === "build" && layer?.effect === "ask" &&
              fileListStages(command))) &&
          await resolveShell(tool,[command],"allow",false) === "allow") return
      if (bashQuestion ? !confirmed?.() : !external(tool) || !confirmed?.(consentKey(original))) await ctx.permission.assert({
        sessionID, agent: event.agent, source: { type: "tool", id: event.id, messageID: event.messageID },
        action: bashQuestion ? bashApproval : approval, resources: [resource], save: [],
        ...(bashQuestion ? {metadata:{required:true,cwd,reason:bashQuestion}} :
          trusted ? {metadata:{required:true}} : {}),
      })
      if (bashQuestion || (trusted && command)) approved?.()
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
      if (trusted && (tool === "automation_create" || tool === "automation_update"))
        automations.add(key(sessionID,event))
      const call = toolKey(sessionID, event, tool)
      if (effect === "ask" && external(tool)) approved?.(consentKey(original))
      else if (effect === "ask" && !(trusted && command))
        admitted.set(call, tool === "shell" ? new Set(shellRequest([resource]).subjects) : true)
      else admitted.delete(call)
    }
  }
  await ctx.tool.hook("execute.before", policyHook(root, options.monitor?.before(before) ?? before))

  await ctx.tool.hook("execute.after", async (event: any) => {
    options.monitor?.finish(event)
    automations.delete(key(event.sessionID,event))
    admitted.delete(toolKey(event.sessionID, event, event.tool))
    if (!guardsOff(root)) await options.checks?.after(event)
  })
  const evaluate = async (event: any, layer?: Decision, confirmed?: (identity?: string | null) => boolean) => {
    if (event.effect === "deny") return
    const isNight = await night(event.sessionID)
    const resources: string[] = (event.resources ?? []).map(String)
    if (event.action === approval || event.action === bashApproval) {
      event.effect = isNight ? "deny" : "ask"
      if (event.action === bashApproval) event.message = `${event.metadata?.reason}\n${event.metadata?.cwd}`
      return
    }
    const source = event.source?.id && event.source.messageID ? event.source : undefined
    const approvedHere = (tool: string) => {
      if (trusted && tool === "shell") return confirmed?.() === true
      const receipt = source && admitted.get(toolKey(event.sessionID, source, tool))
      return tool === "shell"
        ? receipt && receipt !== true && resources.length > 0 && resources.every(resource => receipt.has(resource.trim()))
        : receipt === true
    }
    const grant = roleFallback(event.agent,event.action,resources,isNight)
    if (grant === "deny" || (event.action === "read" && resources.some(path => secretRead(path.replaceAll("\\","/"))))) {
      event.effect = "deny"
      event.message = grant === "deny"
        ? `MUAGBA: роль ${event.agent} работает на чтение. Передайте изменение исполнителю через координатора.`
        : "MUAGBA: защита секретов. Используйте образец без значений или запросите имена переменных."
      return
    }
    const base = baseEffect(event.action,resources,isNight,grant,layer)
    const {effect:decision,binding} = await resolveEffect(event.action, resources, base, isNight,event.agent)
    // The scanner splits pipelines into resources. A search for "git push"
    // in one of them does not turn the other reads into publications.
    if (event.action === "shell" && resources.some(publicationCandidate)) {
      const branch = await evaluateBranchPolicy(branchChecker, resources, {cwd:root})
      if (branch?.decision === "deny") {
        event.effect = "deny"
        event.message = `branch_policy: ${branch.reason}`
        return
      }
      if ((branch?.decision === "ask" || (!branch && resources.some(cmd=>/^git\s+push\b/.test(cmd)))) &&
          !approvedHere("shell")) event.effect = "ask"
    }
    const approved = external(event.action) ? confirmed?.(consentKey(binding)) ||
      (!binding && !layer && !profile?.(event.action,resources) && !projectRuleEffect(policy,event.action) &&
        resources.length === 1 && resources[0] === "*" && approvedHere(event.action)) :
      approvedHere(event.action) || (event.action === "edit" && tools.writes.some(approvedHere))
    if (decision === "deny") {
      event.effect = "deny"
      event.message = `MUAGBA: запрещено для ${event.action} политикой проекта или запуска. Проверьте /muagba-base/permission-explain и обратитесь к владельцу.`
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
    return !!approved
  }
  const check = options.monitor?.evaluate(evaluate) ?? evaluate
  await ctx.permission.hook("evaluate", policyHook(root, async (event:any) => {
    await check(event)
    // OpenCode 2.6.7 builds the request from the original metadata reference.
    // Assigning a new object here cannot mark a metadata-less request required.
    if (!trusted || event.effect !== "ask" || event.metadata) return
    // OpenCode 2.6.7 automation/code.ts probes capabilities with assertNotDenied
    // and allows, then asserts with automation metadata. Leave the probes at
    // ask; only the final assertion can request the actual owner's decision.
    if (event.source?.type === "tool" && automations.has(key(event.sessionID,event.source))) return
    try {
      await ctx.permission.assert({sessionID:event.sessionID, agent:event.agent,
        ...(event.source ? {source:event.source} : {}),
        action:approval, resources:event.resources.map((r:string)=>`${event.action}: ${r}`),
        save:[], metadata:{required:true}})
      event.effect = "allow"
    } catch {
      event.effect = "deny"
      event.message = "MUAGBA: операция не подтверждена"
    }
  }))
}
