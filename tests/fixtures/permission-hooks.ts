// Historical reference for regression tests only. Not part of the plugin package.
import { daytime, rx, settings, secretRead } from "../../src/permissions/legacy/settings.ts"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { claudeToolInput, runScript } from "../../src/adapter.ts"
import { loadRules } from "../../src/branches.ts"
import { agentDir } from "../../src/config.ts"
import { matchingSiblingPolicy, provisionSibling } from "../../src/location-policy.ts"
import { nightAllowed, nightDenied, nightPolicyFiles } from "../../src/night.ts"
import { deferAtNight, tools } from "../../src/permissions/project-defaults.ts"
import {
  baseShell, checkCommand, gitConfigured, gitDirectory, inheritsToolFallback, mergeRules, needsApproval,
  legacyReadOnlyRules, nightGrant, ownerAllows, projectPython, projectRoot, readers, shellRecheck,
  verifyInvocation, protectedInvocation, hasAccess, owner, launcher, readerDenied, type Policy, type Rule,
} from "../../src/permissions.ts"
import {
  branchStage, evaluateBranchPolicy, inheritedPushWorktree, inheritsShell, mentionsPublication, requiresBranchPolicy,
  registeredPushWorktree, shellParts, shellRule, timeoutCommand,
} from "../../src/policy.ts"
import { routineShell } from "../../src/routine-shell.ts"
import { canonicalPath, isInside, permissionsFile } from "../../src/project-permissions.ts"
import { connectionPolicyDir, legacyMcpPolicyDir } from "../../src/permissions/connection-rules.ts"
import type { ResolveConnection } from "../../src/permissions/connection-hooks.ts"
import type { IsNight, ProfileEffect } from "../../src/permissions/launch-profile.ts"

const bashApproval = "muagba_bash_operation"

function bashQuestion(stdout: string): string | undefined {
  if (!stdout.trim()) return
  let output
  try { output = JSON.parse(stdout)?.hookSpecificOutput }
  catch { throw new Error("muagba: guard-bash вернул некорректный JSON") }
  if (output?.hookEventName !== "PreToolUse" || output.permissionDecision !== "ask" ||
      typeof output.permissionDecisionReason !== "string" || !output.permissionDecisionReason.trim())
    throw new Error("muagba: неизвестный ответ guard-bash")
  return output.permissionDecisionReason
}

const projectCommand = (command: string) => settings.projectCommands.some(name => command.startsWith(name+" "))

type Options = {
  root: string
  main: string
  pluginRoot: string
  permissions: Policy | undefined
  projectMode: boolean
  templatePermissions: Rule[]
  invalidPolicy: () => boolean
  compiledPermissions: () => boolean
  nightMode: IsNight
  profile?: ProfileEffect
  sessionAgent: (sessionID: string) => string | undefined
  connection?: ResolveConnection
  noteMorning: (action: string, resources: string[], sessionID: string, role?: string) => void
  logEvent: (event: string, extra: Record<string, unknown>) => void
}

export function createPermissionHooks(ctx: any, options: Options) {
  const {
    root, main, pluginRoot, permissions, projectMode, templatePermissions,
    invalidPolicy, compiledPermissions, nightMode, profile, sessionAgent, connection, noteMorning, logEvent,
  } = options
  const nightDenyFiles = nightPolicyFiles(pluginRoot, main, root)
  const calls = new Map<string,{command:string; cwd:string; checkout:string}>()
  const treeLists = new Map<string,Set<string>>()
  const trees = () => new Set(execFileSync("git",["-C",main,"worktree","list","--porcelain","-z"],
    {encoding:"utf8",timeout:3000}).split("\0").filter(r=>r.startsWith("worktree ")).map(r=>r.slice(9)))
  const callKey = (session:string, source:any) => JSON.stringify([session,source?.messageID,source?.id])

  const before = async (event: any, _policy?: unknown, consumeConfirmation?: () => boolean, approved?: () => void) => {
    if (invalidPolicy()) throw new Error("muagba: проверьте .opencode/permissions.json в основном checkout и выполните /reload")
    const night = await nightMode(event.sessionID)
    if (night && deferAtNight.has(event.tool)) {
      noteMorning(event.tool, [], event.sessionID)
      throw new Error("muagba night: вопрос отложен до утра, продолжи независимую работу")
    }
    if (projectMode) return
    const input = event.input ?? {}
    if (profile) {
      const { tool } = event
      const action = tools.writes.includes(tool) ? "edit" : tool
      const command = tool === "shell" && typeof input.command === "string" ? input.command : undefined
      const path = input.path ?? input.filePath
      const resources = command === undefined ? (typeof path === "string" ? [path] : [tool])
        : shellParts(command) ?? [command]
      const restriction = profile(action, resources)
      if (restriction?.effect === "deny") throw new Error(`MUAGBA: ${restriction.source}`)
      if (restriction?.effect === "ask" && night) {
        noteMorning(action, resources, event.sessionID, event.agent)
        throw new Error(`MUAGBA: действие ${action} отложено до утра`)
      }
    }
    // The registration wraps both this hook and the monitor in whenGuarded.
    if (permissions && event.tool === "execute" && typeof input.code === "string") {
      const move = /\btools\.opencode\.session\.move\(\s*\{\s*directory\s*:\s*(['"])([^'"\n]+)\1\s*\}\s*\)/.exec(input.code)
      if (move) await provisionSibling(main,resolve(root,move[2]))
    }

    if (tools.writes.includes(event.tool)) {
      const payload = claudeToolInput(event.tool, input)
      const paths: string[] =
        event.tool === "patch" && payload.tool_input.patch_paths?.length
          ? payload.tool_input.patch_paths
          : [payload.tool_input.file_path]
      for (const path of paths) {
        if (!path) continue
        const absolute = resolve(root,path)
        const target = canonicalPath(isAbsolute(path) ? path : `${root}/${path}`)
        if (target !== canonicalPath(absolute)) throw new Error("muagba: неоднозначный путь редактирования")
        if ([main, root].some(dir => [connectionPolicyDir, legacyMcpPolicyDir].some(setting =>
          [absolute,target].some(file => isInside(join(dir, setting),file)))))
          throw new Error("muagba: правила подключений меняет владелец проекта")
        if (permissions && [absolute,target].includes(join(main,permissionsFile)))
          throw new Error("muagba: политику разрешений меняет владелец проекта")
        const result = await runScript(join(pluginRoot, "scripts", "protect-paths.sh"), {
          cwd: root,
          input: JSON.stringify({ ...payload, tool_input: { ...payload.tool_input, file_path: path } }),
          env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
          timeoutMs: 15_000,
        })
        if (result.timedOut || result.code !== 0) {
          let owner = dirname(resolve(root, path))
          while (!existsSync(owner) && dirname(owner) !== owner) owner = dirname(owner)
          logEvent("guard", { hook: "protect-paths", tool: event.tool, path, cwd: owner, session_id: event.sessionID })
          throw new Error(result.stderr.trim() || `muagba: path is protected: ${path}`)
        }
      }
    }

    if (event.tool === "shell") {
      const command = String(input.command ?? "")
      const cwd = input.workdir ? resolve(root, String(input.workdir)) : root
      let workdir = cwd
      const checked = timeoutCommand(command) ?? command
      if (permissions) verifyInvocation(permissions,checked,root,workdir)
      if (permissions && permissions.profiles.some(p => p.checks?.includes(checked) ||
          (p.checkArgs && checked.startsWith(launcher+" ")))) {
        const role = event.agent ?? (await ctx.session.get({sessionID:event.sessionID})).agent
        if (!role || !checkCommand(permissions, role, checked, root, workdir))
          throw new Error("muagba: не совпала роль, каталог или содержимое запускателя")
      }
      if (workdir !== root) {
        try {
          workdir = execFileSync("git", ["-C", workdir, "rev-parse", "--show-toplevel"],
            { encoding: "utf8", stdio: ["ignore","pipe","pipe"] }).trim()
        } catch { /* каталог вне Git */ }
      }
      if (rx.delivery.test(command) &&
          existsSync(join(workdir, ".opencode", "branch-rules.json")) &&
          loadRules(workdir).rules.delivery && (await ctx.session.get({sessionID: event.sessionID})).parentID)
        throw new Error("Публикацией и интеграцией управляет координатор")
      const result = await runScript(join(pluginRoot, "scripts", "guard-bash.sh"), {
        cwd,
        input: JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: String(input.command ?? "") },
          cwd,
        }),
        env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
        timeoutMs: 15_000,
      })
      if (result.timedOut || result.code !== 0) {
        logEvent("guard", { hook: "guard-bash", tool: "shell", cwd, session_id: event.sessionID })
        throw new Error(result.stderr.trim() || "muagba: guard-bash: command is blocked")
      }
      const question = bashQuestion(result.stdout)
      // Имя новой ветки — после разбора опасных команд: запрет на ветку
      // не должен прятать запрет на `reset --hard` в той же строке.
      const branchResult = await runScript(join(pluginRoot, "scripts", "branch_guard.sh"), {
        cwd: workdir,
        input: JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: String(input.command ?? "") },
          cwd: workdir,
        }),
        env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
        timeoutMs: 15_000,
      })
      if (branchResult.timedOut || branchResult.code !== 0) {
        logEvent("guard", { hook: "branch-guard", tool: "shell", cwd: workdir, session_id: event.sessionID })
        throw new Error(branchResult.stderr.trim() || "muagba: branch name is blocked")
      }
      if (question) {
        if (night) {
          noteMorning("shell", [command], event.sessionID, event.agent)
          throw new Error("muagba night: действие shell отложено до утра")
        }
        if (!consumeConfirmation?.()) {
          await ctx.permission.assert({
            sessionID:event.sessionID, agent:event.agent,
            source:{type:"tool", id:event.id, messageID:event.messageID},
            action:bashApproval, resources:[command], save:[],
            metadata:{required:true, cwd:resolve(root,input.workdir || "."), reason:question},
          })
          approved?.()
        }
      }
      if (event.id && event.messageID && (permissions || mentionsPublication(command) || rx.trackWrapper.test(command))) {
        if (permissions && rx.createTree.test(command)) treeLists.set(callKey(event.sessionID,event),trees())
        if (calls.size >= 512) calls.delete(calls.keys().next().value!)
        calls.set(callKey(event.sessionID,event),{command,cwd,checkout:workdir})
      }
    }
  }

  const after = async (event: any) => {
    if (projectMode) return
    const key = callKey(event.sessionID,event)
    const before = treeLists.get(key)
    treeLists.delete(key)
    calls.delete(callKey(event.sessionID,event))
    if (before && event.status === "completed") {
      for (const tree of trees()) if (!before.has(tree)) await provisionSibling(main,tree)
    }
    if (event.tool !== "shell" && !tools.writes.includes(event.tool)) return
    const payload = claudeToolInput(event.tool, event.input ?? {})
    const result = await runScript(join(pluginRoot, "scripts", "frame_lock.py"), {
      cwd: root,
      input: JSON.stringify(payload),
      env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
      timeoutMs: 15_000,
      args: ["guard"],
    })
    const message = result.stdout.trim()
    if (message && event.status === "completed" && event.result && typeof event.result === "object") {
      const content = (event.result as any).content
      if (Array.isArray(content)) content.push({ type: "text", text: message })
      else if (typeof content === "string") (event.result as any).content = `${content}\n${message}`
    }
  }

  const evaluate = async (event: any) => {
    if (invalidPolicy()) {
      event.effect = "deny"
      event.message = "muagba: ошибка .opencode/permissions.json в основном checkout"
      return
    }
    if (projectMode) return
    const night = await nightMode(event.sessionID)
    const raw: string[] = (event.resources ?? []).map(String)
    if (event.effect === "deny") return
    // The SDK applies stored permissions before evaluate. Never inherit
    // their allow, and never apply a prepared night grant to this question.
    if (event.action === bashApproval) {
      event.effect = night ? "deny" : "ask"
      event.message = `${event.metadata?.reason}\n${event.metadata?.cwd}`
      if (night) noteMorning("shell", raw, event.sessionID, event.agent)
      return
    }
    const restriction = profile?.(event.action, raw)
    if (restriction?.effect === "deny") {
      event.effect = "deny"
      event.message = restriction.source
      return
    }
    const integration = await connection?.(event.action, raw)
    const bindingRequiresConfirmation = integration?.effect === "ask" && integration.authoritative
    if (integration?.effect === "deny") {
      event.effect = "deny"
      event.message = integration.source
      return
    }
    if (integration?.effect === "ask") {
      event.effect = "ask"
      event.message = integration.source
    }
    const role = event.agent ?? sessionAgent(event.sessionID) ??
      ((permissions || night) ? (await ctx.session.get({sessionID:event.sessionID}).catch(() => undefined))?.agent : undefined)
    if (!night && !restriction && event.effect === "ask" && integration?.effect === "allow" && permissions && role) {
      const [agent, session] = await Promise.all([
        ctx.agent.get({agentID:role}).catch(() => undefined),
        ctx.session.get({sessionID:event.sessionID}).catch(() => undefined),
      ])
      if (agent?.data?.permissions && session && inheritsToolFallback(permissions, role, root, event.action,
        agent.data.permissions, session.permissions ?? [])) event.effect = "allow"
    }
    if (compiledPermissions() && event.action === "shell" &&
        raw.some(cmd => shellRule(cmd,templatePermissions)?.effect === "deny")) {
      event.effect = "deny"
      event.message = "MUAGBA: команда запрещена в блоке обязательных запретов opencode.jsonc"
      return
    }
    const initial = event.effect
    const call = event.action === "shell" ? calls.get(callKey(event.sessionID,event.source)) : undefined
    const audit = {session_id: event.sessionID, cwd: call?.cwd}
    const recheck = (reason:string) => {
      event.effect = shellRecheck(permissions,night,initial,event.effect,reason,code => {
        logEvent("shell_recheck", {
          ...audit, call_id:event.source?.id, role, reason:code,
          proposed:"ask", effect:"allow", stages:raw.length,
        })
      })
    }
    const path = join(pluginRoot,"scripts/branch_policy.py")
    const publication = event.action === "shell" &&
      await requiresBranchPolicy(path,call?.command ?? raw.join(" && "),call?.cwd ?? root)
    const wrapped = !!permissions && event.action === "shell" && raw.some(r => rx.wrapped.test(r))
    const parts = call ? shellParts(call.command) : null
    const aligned = parts && (raw.length === 1 && raw[0] === call?.command ||
      parts.length === raw.length && parts.every((p,i) => p === raw[i]))
    const original = aligned ? parts : raw
    const inner = wrapped ? original.map(r => timeoutCommand(r) ?? r) : original
    const granted = original.map(cmd=>!!permissions && ownerAllows(permissions,role,cmd,night))
    if (call && permissions && event.effect === "allow" && original.some((cmd,i) =>
        !granted[i] && protectedInvocation(cmd,call.cwd,call.checkout))) recheck("protected_path")
    if (permissions && event.action === "shell" && event.effect === "allow" && original.some((cmd,i) => !granted[i] && rx.singleGit.test(cmd)) &&
        (!aligned || call?.cwd !== root || original.length !== 1)) recheck("git_context")
    const directories = inner.map((r,i) => {
      if (!wrapped || !r.startsWith("git -C ")) return
      const explicit = granted[i] && /^git -C (?:'([^']+)'|"([^"]+)"|([^ ]+)) ([a-z][\w-]*(?: .*)?)$/.exec(r)
      if (explicit) return {dir:resolve(call?.cwd ?? root,explicit[1] ?? explicit[2] ?? explicit[3]),command:"git "+explicit[4]}
      return gitDirectory(permissions!,role,root,r)
    })
    const resources = wrapped ? inner.map((r,i) => directories[i]?.command ?? gitConfigured(r) ?? r) : inner
    const scoped = !!permissions && event.action === "shell" && publication &&
      (existsSync(join(agentDir(root),"branch-rules.json")) ||
        existsSync(join(agentDir(main),"branch-rules.json")))
    const python = daytime("python",night) && initial === "ask" && permissions && call && raw.length === 1 &&
      raw[0] === call.command && projectPython(permissions,role,call.command,main,call.cwd)
    const rules = (scoped || wrapped || python) && permissions && role
      ? (await ctx.agent.get({agentID:role}).catch(() => undefined))?.data?.permissions ?? [] : []
    // Only replace MUAGBA's own initial fallback, never a project override.
    const verifiedPython = python && inheritsShell(raw[0],python,rules)
    if (verifiedPython) event.effect = "allow"
    const worktreePush = scoped && aligned && call && daytime("worktreePush",night) && hasAccess("publication",role) && root === main &&
      original.length === 1 && rx.push.test(original[0]) &&
      branchStage(original[0],"allow",rules,false,true,daytime("publicationFallback",night)) === "allow" &&
      (inheritedPushWorktree(root,call.cwd) ||
        dirname(call.cwd) === dirname(root) && registeredPushWorktree(root,call.cwd) &&
        await matchingSiblingPolicy(root,call.cwd))
    const trusted = !!(aligned && (call?.cwd === root || granted.every(Boolean) || worktreePush) && rules.length &&
      original.every(cmd => !rx.wrapper.test(cmd) || shellRule(cmd,rules)?.effect === "allow") &&
      inner.every((cmd,i) => !cmd.startsWith("git -C ") || (directories[i] && (granted[i] || (!publication &&
        !needsApproval(permissions!,role,resources[i],directories[i]!.dir,
          night || !rx.gitAdd.test(resources[i])))))))
    if (wrapped) {
      for (const [i,stage] of original.entries()) for (const cmd of new Set([stage,inner[i],resources[i]])) {
        const rule = shellRule(cmd,rules)
        if (rule?.effect === "deny") { event.effect = "deny"; return }
        const fallback = granted[i] && cmd === resources[i] && rule?.action === "*" && rule.effect === "ask"
        if (!fallback && rule?.effect === "ask" && rule.action === "shell") {
          if (event.effect !== "deny") event.effect = "ask"
          continue
        }
        if (!trusted || (!fallback && rule?.effect !== "allow") || (/^timeout\b/.test(cmd) && !timeoutCommand(cmd)) ||
            (cmd.startsWith("git -c ") && !gitConfigured(cmd))) recheck("wrapper")
      }
    }
    if (permissions || night) {
      if (readerDenied(role,event.action,[...raw,...inner,...resources])) event.effect = "deny"
      if (night && permissions && event.action !== "shell" && event.effect === "allow" &&
          !nightGrant(permissions,role,event.action,resources,root)) event.effect = "ask"
      // A validated, single daytime test invocation already passed both rule checks.
      if (!verifiedPython && event.action === "shell" && event.effect === "allow" &&
          (night || !compiledPermissions()) && (!resources.length || resources.some((cmd,i) =>
            !granted[i] && (projectCommand(cmd) && (!call || projectRoot(call.cwd) !== main) ||
              needsApproval(permissions ?? {version:1,profiles:[]},role,cmd,
                directories[i]?.dir ?? (projectCommand(cmd) ? call?.cwd : undefined) ?? root,night,
                projectCommand(cmd) ? call?.checkout : undefined))))) {
        recheck("arguments")
      }
    }

    if (night) {
      const hit = nightDenied([...raw,...inner,...resources], String(event.action), nightDenyFiles)
      if (hit) {
        event.effect = "deny"
        event.message = `muagba night: запрещено правилом ${hit}`
        logEvent("night_deny", { ...audit, action: event.action, rule: hit })
        noteMorning(String(event.action), resources, event.sessionID, role)
        return
      }
    }

    if (event.action === "shell" && String(event.effect) !== "deny" && publication) {
      const pending: string[] = []
      const policy = await evaluateBranchPolicy(
        path, resources,
        { cwd: call?.cwd ?? root, command:call?.command ?? raw.join(" && "),
          local: scoped && trusted ? (cmd,branch) => {
            const decision = branchStage(cmd,branch,rules,!needsApproval(permissions!,role,cmd,root,true),
              hasAccess("publication",role),daytime("publicationFallback",night))
            if (decision === "ask") pending.push(cmd)
            return decision
          } : undefined },
      )
      if (scoped && !trusted && policy?.decision !== "deny") {
        event.effect = "ask"
        event.message = "muagba: не удалось подтвердить контекст всех операций публикации"
        if (night && !aligned) {
          noteMorning("shell",resources,event.sessionID,role)
          event.effect = "deny"
          return
        }
      } else if (policy && ((scoped && trusted) || policy.decision !== "allow" || event.effect === "allow" ||
          (!permissions && daytime("unscopedPublication",night) && resources.length === 1 && shellParts(resources[0])?.length === 1))) {
        event.effect = policy.decision
        if (night && !restriction && !bindingRequiresConfirmation && policy.decision === "ask" && pending.length &&
            nightAllowed("shell",pending,process.env.MUAGBA_NIGHT_APPROVED || "",role)) event.effect = "allow"
        if (policy.reason) event.message = `muagba branch_policy: ${policy.reason}`
         logEvent("branch_policy", {
          ...audit,
          action: event.action,
          effect: policy.decision,
        })
      }
    }

    if (restriction?.effect === "ask" && String(event.effect) !== "deny") {
      event.effect = "ask"
      event.message = restriction.source
    } else if (integration && bindingRequiresConfirmation && String(event.effect) === "allow") {
      event.effect = "ask"
      event.message = integration.source
    }
    if (night && event.effect === "ask") {
      if (!restriction && !bindingRequiresConfirmation && (!wrapped || trusted) &&
          nightAllowed(event.action, resources, process.env.MUAGBA_NIGHT_APPROVED || "", role)) {
        event.effect = "allow"
        event.message = "muagba night: действие утверждено на подготовке"
      } else {
        event.effect = "deny"
        event.message =
          "muagba night: человека нет, действие не утверждено на подготовке. " +
            "Отложи его в утренний журнал (morning.md) и возьми независимую задачу."
        logEvent("night_deferred", { ...audit, action: event.action, role })
        noteMorning(String(event.action), resources, event.sessionID, role)
      }
    }

    if (event.action === "read") {
      const isSecret = raw.some(resource => secretRead(resource.replace(/\\/g, "/")))
      if (isSecret) {
        event.effect = "deny"
        event.message = settings.secretMessage
      }
    }

    if (event.effect !== "allow") {
      logEvent("permission", { ...audit, action: event.action, role, effect: event.effect })
    }
  }

  const applyBuiltinRoles = (editor: any, registeredRoles: ReadonlyMap<string, unknown>) => {
    if (!permissions) return
    editor.update(owner, (agent: any) => {
      agent.permissions = mergeRules(permissions,owner,root,agent.permissions)
    })
    const grants = [...baseShell, ...routineShell(false)].map(resource=>({action:"shell",resource,effect:"allow"}))
    for (const id of settings.builtinReaders) {
      if (registeredRoles.has(id)) continue
      editor.update(id,(agent:any)=>{
        agent.permissions = [...grants, ...(agent.permissions ?? [])]
      })
    }
  }

  const applyRole = (id: string, agent: { permissions?: Rule[] }) => {
    if (permissions) {
      agent.permissions = mergeRules(permissions,id,root,agent.permissions)
    } else if (!projectMode && readers.has(id)) {
      agent.permissions = legacyReadOnlyRules()
    }
  }

  return { before, after, evaluate, applyBuiltinRoles, applyRole }
}
