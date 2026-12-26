import { Plugin } from "@opencode/plugin"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { agentDir, guardsOff, PLUGIN_ROOT } from "./config"
import { runtimePaths } from "./shared/runtime-paths.ts"
import { archiveCompaction } from "./context/compaction-archive.ts"
import { configurationSetupTool } from "./configuration/setup.ts"
import { orchestrationDefinitions } from "./orchestration/configuration.ts"
import { claudeToolInput, runScript } from "./adapter"
import { nightDenied, nightAllowed } from "./night"
import { baseShell, gitConfigured, gitDirectory, projectRoot, projectPython, loadPolicy, mergeRules, readers, checkCommand, needsApproval, nightGrant, ownerAllows, shellRecheck, verifyInvocation } from "./permissions"
import { routineShell } from "./routine-shell.ts"
import { hasCompiledPermissions, readPermissionRules, syncPermissions } from "./permissions-config.ts"
import { collectPermissionSources } from "./permission-sources.ts"
import { parseProjectPermissions, permissionsFile, readPolicyFile } from "./project-permissions"
import { registerProjectPermissions } from "./project-permission-hooks"
import { branchStage, environmentNames, evaluateBranchPolicy, inheritedPushWorktree, inheritsShell, registeredPushWorktree, shellParts, shellRule, simpleFeaturePush, timeoutCommand } from "./policy"
import { BranchRulesError, loadRules, planDispatch } from "./branches"
import { managed } from "./managed"
import { routingCommandPrompt } from "./routing-admin"
import { matchingSiblingPolicy, prepareLocation, provisionSibling } from "./location-policy"
import { Progress } from "./progress-rpc"
import { readTaskProgress } from "./task-progress"
import {
  greenKeys,
  looksLikeQuestion,
  markGreen,
  recordGateFailure,
  runGate,
  treeState,
  unmarkGreen,
} from "./gate"

const IMPLEMENTER_ROLES = new Set(["implementer", "implementer-deep", "implementer-light"])
const READ_ONLY_ROLES = new Set([
  "architect",
  "researcher",
  "researcher-light",
  "reviewer",
  "reviewer-deep",
  "acceptance",
])

type SessionMeta = {
  parentID?: string
  agent?: string
  projectID?: string
  location?: string
}

function parseFrontmatter(text: string): { front: Record<string, string>; body: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { front: {}, body: text }
  const front: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (kv) front[kv[1]] = kv[2].trim()
  }
  return { front, body: match[2] }
}

function readDirNames(path: string): string[] {
  try {
    return readdirSync(path).filter((name) => {
      try {
        return statSync(join(path, name)).isDirectory()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

export default Plugin.define({
  id: "muagba.base",
  async setup(ctx) {
    const root = ctx.location.directory
    const main = projectRoot(root)
    const configFile = join(root,"opencode.jsonc")
    const configTemplate = readFileSync(join(PLUGIN_ROOT,"template/opencode.jsonc"),"utf8")
    const templatePermissions = readPermissionRules(configTemplate) ?? []
    let compiledPermissions = false
    try { compiledPermissions = hasCompiledPermissions(configFile) } catch { /* native config reports invalid input */ }
    let permissions: ReturnType<typeof loadPolicy>
    let projectPermissions: ReturnType<typeof parseProjectPermissions>
    let invalidPolicy = false
    try {
      projectPermissions = parseProjectPermissions(readPolicyFile(join(main, permissionsFile)))
      if (!projectPermissions) permissions = loadPolicy(main)
    } catch { invalidPolicy = true }
    const projectID = ctx.location.project?.id
    const pluginRoot = PLUGIN_ROOT
    await ctx.rpc.register(Progress, {
      snapshot: async (input) => {
        const { sessionID, feature } = input as { sessionID: string; feature?: string }
        if (feature !== undefined && !/^\d{3}$/.test(feature)) return { progress: null }
        let session = await ctx.session.get({ sessionID }).catch(() => undefined)
        if (!session || (projectID ? session.projectID !== projectID : session.location?.directory !== root)) {
          return { progress: null }
        }
        while (session.parentID) {
          const parent = await ctx.session.get({ sessionID: session.parentID }).catch(() => undefined)
          if (!parent || (projectID ? parent.projectID !== projectID : parent.location?.directory !== root)) {
            return { progress: null }
          }
          session = parent
        }
        const directory = session.location?.directory ?? root
        return { progress: readTaskProgress(directory, session.id, feature) }
      },
    })
    const logEvent = (event: string, extra: Record<string, unknown> = {}) => {
      const cwd = typeof extra.cwd === "string" ? extra.cwd : root
      const record = {
        ts: new Date().toISOString(),
        event,
        cwd,
        ...extra,
      }
      try {
        const path = cwd === root ? paths?.journal : runtimePaths(cwd).journal
        if (!path) return
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        appendFileSync(path, JSON.stringify(record) + "\n", { mode: 0o600 })
      } catch {
        // Logging must never break a tool call.
      }
    }

    let paths: ReturnType<typeof runtimePaths> | undefined
    try { paths = runtimePaths(root) } catch { /* Logging is best-effort. */ }
    logEvent("setup", { plugin_id: "muagba.base", projectID, pluginRoot })

    // Корень плагина для скриптов вне сессии (land, night-switch). При
    // установке `github:`-источником локального пути в конфиге нет, поэтому
    // записываем фактический корень; plugin-root читает его первым.
    try {
      mkdirSync(agentDir(root), { recursive: true })
      writeFileSync(join(agentDir(root), "muagba-root"), pluginRoot + "\n")
    } catch {
      // Запись подсказки не должна мешать старту.
    }

    // Сборка не из тега или в репозитории есть новее — сказать агенту в
    // первой же сессии. Проверка ничего не решает и не мешает старту.
    let versionWarning = ""
    try {
      const vc = await runScript(join(pluginRoot, "scripts", "version_check.py"), {
        cwd: root,
        env: { MUAGBA_PLUGIN_ROOT: pluginRoot, MUAGBA_PROJECT_DIR: root },
        timeoutMs: 10_000,
      })
      versionWarning = vc.stdout.trim()
      if (versionWarning) logEvent("version_warning", { text: versionWarning })
    } catch {
      // Проверка версии — отчёт, а не гейт.
    }

    // Файлы каркаса в проекте обновляются сами (ADR-0017): лаунчер, land,
    // правила базы в AGENTS.md. Без этого обновление плагина не доезжало до
    // проекта — так у narta остался ручной night-switch и не появился
    // plugin-root. Скрипт сам берёт окно блокировки и молчит, если версия та же.
    let syncReport = ""
    try {
      if (root === main || (!permissions && !projectPermissions)) {
        const sync = await runScript(join(pluginRoot, "scripts", "template_sync.py"), {
          cwd: root,
          input: JSON.stringify({ cwd: root }),
          env: { MUAGBA_PLUGIN_ROOT: pluginRoot, MUAGBA_PROJECT_DIR: root },
          timeoutMs: 30_000,
        })
        syncReport = sync.stdout.trim()
        if (syncReport) logEvent("template_sync", { text: syncReport })
      }
    } catch {
      // Синхронизация каркаса — отчёт; сессия не должна из-за неё падать.
    }

    // Project data lives in .opencode; scripts can still be called with this env.
    await ctx.shell.hook("create.before", (event: any) => {
      event.env.MUAGBA_PLUGIN_ROOT = pluginRoot
      event.env.MUAGBA_PROJECT_DIR = root
      event.env.MUAGBA_DIR = agentDir(root)
    })

    const calls = new Map<string,{command:string; cwd:string}>()
    const treeLists = new Map<string,Set<string>>()
    const trees = () => new Set(execFileSync("git",["-C",main,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",timeout:3000}).split("\0").filter(r=>r.startsWith("worktree ")).map(r=>r.slice(9)))
    const callKey = (session:string, source:any) => JSON.stringify([session,source?.messageID,source?.id])
    await ctx.tool.hook("execute.before", async (event: any) => {
      if (invalidPolicy) throw new Error("muagba: проверьте .opencode/permissions.json в основном checkout и выполните /reload")
      if (event.tool === "question" && nightMode(event.sessionID)) {
        noteMorning("question", [], event.sessionID)
        throw new Error("muagba night: вопрос отложен до утра, продолжи независимую работу")
      }
      if (projectPermissions) return
      if (!nightMode(event.sessionID) && guardsOff(root)) return
      const input = event.input ?? {}
      const dir = agentDir(root)
      if (permissions && event.tool === "execute" && typeof input.code === "string") {
        const move = /\btools\.opencode\.session\.move\(\s*\{\s*directory\s*:\s*(['"])([^'"\n]+)\1\s*\}\s*\)/.exec(input.code)
        if (move) await provisionSibling(main,resolve(root,move[2]))
      }

      if (event.tool === "edit" || event.tool === "write" || event.tool === "patch") {
        const payload = claudeToolInput(event.tool, input)
        const paths: string[] =
          event.tool === "patch" && payload.tool_input.patch_paths?.length
            ? payload.tool_input.patch_paths
            : [payload.tool_input.file_path]
        for (const path of paths) {
          if (!path) continue
          if (permissions && resolve(root,path) === join(main,".opencode","permissions.json"))
            throw new Error("muagba: политику разрешений меняет владелец проекта")
          const result = await runScript(join(pluginRoot, "scripts", "protect-paths.sh"), {
            cwd: root,
            input: JSON.stringify({ ...payload, tool_input: { ...payload.tool_input, file_path: path } }),
            env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
            timeoutMs: 15_000,
          })
          if (result.code === 2) {
            let owner = dirname(resolve(root, path))
            while (!existsSync(owner) && dirname(owner) !== owner) owner = dirname(owner)
            logEvent("guard", { hook: "protect-paths", tool: event.tool, path, cwd: owner })
            throw new Error(result.stderr.trim() || `muagba: path is protected: ${path}`)
          }
        }
      }

      if (event.tool === "shell") {
        const command = String(input.command ?? "")
        let workdir = input.workdir ? resolve(root, String(input.workdir)) : root
        const checked = timeoutCommand(command) ?? command
        if (permissions) verifyInvocation(permissions,checked,root,workdir)
        if (permissions && permissions.profiles.some(p => p.checks?.includes(checked) ||
            (p.checkArgs && checked.startsWith("./.opencode/check.sh ")))) {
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
        if (/(?:^|[\s;&|])\S*\.opencode\/(?:push-branch|land)(?:\s|$)/.test(command) &&
            existsSync(join(workdir, ".opencode", "branch-rules.json")) &&
            loadRules(workdir).rules.delivery && (await ctx.session.get({sessionID: event.sessionID})).parentID)
          throw new Error("Публикацией и интеграцией управляет координатор")
        const result = await runScript(join(pluginRoot, "scripts", "guard-bash.sh"), {
          cwd: workdir,
          input: JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: String(input.command ?? "") },
            cwd: workdir,
          }),
          env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
          timeoutMs: 15_000,
        })
        if (result.code === 2) {
          logEvent("guard", { hook: "guard-bash", tool: "shell", cwd: workdir })
          throw new Error(result.stderr.trim() || "muagba: command is blocked")
        }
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
        if (branchResult.code === 2) {
          logEvent("guard", { hook: "branch-guard", tool: "shell", cwd: workdir })
          throw new Error(branchResult.stderr.trim() || "muagba: branch name is blocked")
        }
        if (event.id && event.messageID && (permissions || /\btimeout\b|git -[cC] /.test(command) || existsSync(join(dir,"hooks","branch_policy.py")))) {
          if (permissions && /\bworktree\s+add\b/.test(command)) treeLists.set(callKey(event.sessionID,event),trees())
          if (calls.size >= 512) calls.delete(calls.keys().next().value!)
          calls.set(callKey(event.sessionID,event),{command,cwd:resolve(root,input.workdir || ".")})
        }
      }
    })

    await ctx.tool.hook("execute.after", async (event: any) => {
      if (projectPermissions) return
      const key = callKey(event.sessionID,event)
      const before = treeLists.get(key)
      treeLists.delete(key)
      calls.delete(callKey(event.sessionID,event))
      if (before && event.status === "completed") {
        for (const tree of trees()) if (!before.has(tree)) await provisionSibling(main,tree)
      }
      if (guardsOff(root)) return
      if (!["edit", "write", "patch", "shell"].includes(event.tool)) return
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
    })

    await ctx.permission.hook("evaluate", async (event: any) => {
      if (invalidPolicy) {
        event.effect = "deny"
        event.message = "muagba: ошибка .opencode/permissions.json в основном checkout"
        return
      }
      if (projectPermissions) return
      const night = nightMode(event.sessionID)
      if (!night && guardsOff(root)) return
      const role = event.agent ?? sessions.get(event.sessionID)?.agent ??
        ((permissions || night) ? (await ctx.session.get({sessionID:event.sessionID}).catch(() => undefined))?.agent : undefined)
      const raw: string[] = (event.resources ?? []).map(String)
      if (compiledPermissions && event.action === "shell" &&
          raw.some(cmd => shellRule(cmd,templatePermissions)?.effect === "deny")) {
        event.effect = "deny"
        event.message = "MUAGBA: команда запрещена в блоке обязательных запретов opencode.jsonc"
        return
      }
      const initial = event.effect
      const call = event.action === "shell" ? calls.get(callKey(event.sessionID,event.source)) : undefined
      const recheck = (reason:string) => {
        event.effect = shellRecheck(permissions,night,initial,event.effect,reason,code => {
          logEvent("shell_recheck", {
            session_id:event.sessionID, call_id:event.source?.id, role, reason:code,
            proposed:"ask", effect:"allow", stages:raw.length,
            cwd: call?.cwd ?? root,
          })
        })
      }
      const publication = /\b(?:push|gh pr (?:merge|create))\b/.test(call?.command ?? raw.join(" "))
      const wrapped = !!permissions && event.action === "shell" && raw.some(r => /(?:^|[;&|\n])\s*(?:timeout|git -[cC]) /.test(r))
      const parts = call ? shellParts(call.command) : null
      const aligned = parts && (raw.length === 1 && raw[0] === call?.command ||
        parts.length === raw.length && parts.every((p,i) => p === raw[i]))
      const original = aligned ? parts : raw
      const inner = wrapped ? original.map(r => timeoutCommand(r) ?? r) : original
      const granted = original.map(cmd=>!!permissions && ownerAllows(permissions,role,cmd,night))
      if (permissions && event.action === "shell" && event.effect === "allow" && original.some((cmd,i) => !granted[i] && /^git (?:worktree add|add) /.test(cmd)) &&
          (!aligned || call?.cwd !== root || original.length !== 1)) recheck("git_context")
      const directories = inner.map((r,i) => {
        if (!wrapped || !r.startsWith("git -C ")) return
        const explicit = granted[i] && /^git -C (?:'([^']+)'|"([^"]+)"|([^ ]+)) ([a-z][\w-]*(?: .*)?)$/.exec(r)
        if (explicit) return {dir:resolve(call?.cwd ?? root,explicit[1] ?? explicit[2] ?? explicit[3]),command:"git "+explicit[4]}
        return gitDirectory(permissions!,role,root,r)
      })
      const resources = wrapped ? inner.map((r,i) => directories[i]?.command ?? gitConfigured(r) ?? r) : inner
      const localPolicy = join(agentDir(root), "hooks", "branch_policy.py")
      const path = permissions && !existsSync(localPolicy) ? join(agentDir(main),"hooks","branch_policy.py") : localPolicy
      const scoped = !!permissions && event.action === "shell" && publication && existsSync(path)
      const python = !night && initial === "ask" && permissions && call && raw.length === 1 &&
        raw[0] === call.command && projectPython(permissions,role,call.command,main,call.cwd)
      const rules = (scoped || wrapped || python) && permissions && role
        ? (await ctx.agent.get({agentID:role}).catch(() => undefined))?.data?.permissions ?? [] : []
      // Only replace MUAGBA's own initial fallback, never a project override.
      const verifiedPython = python && inheritsShell(raw[0],python,rules)
      if (verifiedPython) event.effect = "allow"
      const worktreePush = scoped && aligned && call && !night && role === "build" && root === main &&
        original.length === 1 && simpleFeaturePush(original[0]) &&
        branchStage(original[0],"allow",rules,false,true,true) === "allow" &&
        (inheritedPushWorktree(root,call.cwd,path) ||
          dirname(call.cwd) === dirname(root) && registeredPushWorktree(root,call.cwd,path) &&
          await matchingSiblingPolicy(root,call.cwd))
      const trusted = !!(aligned && (call?.cwd === root || granted.every(Boolean) || worktreePush) && rules.length &&
        original.every(cmd => !/^(?:timeout|git -[cC]) /.test(cmd) || shellRule(cmd,rules)?.effect === "allow") &&
        inner.every((cmd,i) => !cmd.startsWith("git -C ") || (directories[i] && (granted[i] || (!publication &&
          !needsApproval(permissions!,role,resources[i],directories[i]!.dir,
            night || !resources[i].startsWith("git add ")))))))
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
        if (readers.has(role) && event.action === "edit") event.effect = "deny"
        if (night && permissions && event.action !== "shell" && event.effect === "allow" &&
            !nightGrant(permissions,role,event.action,resources,root)) event.effect = "ask"
        // A validated, single daytime test invocation already passed both rule checks.
        if (!verifiedPython && event.action === "shell" && event.effect === "allow" &&
            (night || !compiledPermissions) && (!resources.length || resources.some((cmd,i) =>
              !granted[i] && (cmd.startsWith("ruff ") && (!call || projectRoot(call.cwd) !== main) ||
                needsApproval(permissions ?? {version:1,profiles:[]},role,cmd,
                  directories[i]?.dir ?? (cmd.startsWith("ruff ") ? call?.cwd : undefined) ?? root,night))))) {
          recheck("arguments")
        }
      }

      if (night) {
        const hit = nightDenied([...raw,...inner,...resources], String(event.action), nightDenyFiles)
        if (hit) {
          event.effect = "deny"
          event.message = `muagba night: запрещено правилом ${hit}`
          logEvent("night_deny", { action: event.action, rule: hit })
          noteMorning(String(event.action), resources, event.sessionID, role)
          return
        }
      }

      // Проектная политика веток — образец `.opencode/hooks/branch_policy.py`.
      // Файла нет — нет и правила: схему веток проект выбирает сам.
      if (event.action === "shell" && String(event.effect) !== "deny") {
        const pending: string[] = []
        const policy = await evaluateBranchPolicy(
          path, resources,
          { cwd: call?.cwd ?? root, env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
            local: scoped && trusted ? (cmd,branch) => {
              const decision = branchStage(cmd,branch,rules,!needsApproval(permissions!,role,cmd,root,true),role === "build",!night)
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
            (!permissions && !night && resources.length === 1 && shellParts(resources[0])?.length === 1))) {
          event.effect = policy.decision
          if (night && policy.decision === "ask" && pending.length &&
              nightAllowed("shell",pending,process.env.MUAGBA_NIGHT_APPROVED || "",role)) event.effect = "allow"
          if (policy.reason) event.message = `muagba branch_policy: ${policy.reason}`
          logEvent("branch_policy", {
            action: event.action,
            effect: policy.decision,
          })
        }
      }

      if (night && event.effect === "ask") {
        if ((!wrapped || trusted) && nightAllowed(event.action, resources, process.env.MUAGBA_NIGHT_APPROVED || "", role)) {
          event.effect = "allow"
          event.message = "muagba night: действие утверждено на подготовке"
        } else {
          event.effect = "deny"
          event.message =
            "muagba night: человека нет, действие не утверждено на подготовке. " +
            "Отложи его в утренний журнал (morning.md) и возьми независимую задачу."
          logEvent("night_deferred", { action: event.action, role })
          noteMorning(String(event.action), resources, event.sessionID, role)
        }
      }

      // Base deny: .env is a secret, .env.example is the file to fill in.
      if (event.action === "read") {
        const isSecret = (event.resources ?? []).some((resource: string) => {
          const value = String(resource).replace(/\\/g, "/")
          if (value.endsWith(".env.example")) return false
          return /(^|\/)\.env(\.|$)/.test(value)
        })
        if (isSecret) {
          event.effect = "deny"
          event.message =
            "muagba: .env — секрет. Читай .env.example или попроси человека открыть нужное значение."
        }
      }

      if (event.effect !== "allow") {
        logEvent("permission", { session_id: event.sessionID, action: event.action, role, effect: event.effect })
      }
    })

    // Register base roles from agents/*.md. Models stay in the project's opencode.jsonc.
    const agentsDir = join(pluginRoot, "agents")
    const roleBodies = new Map<string, { description: string; body: string }>()
    if (existsSync(agentsDir)) {
      for (const name of readdirSync(agentsDir).filter((f) => f.endsWith(".md"))) {
        const text = readFileSync(join(agentsDir, name), "utf8")
        const { front, body } = parseFrontmatter(text)
        roleBodies.set(name.replace(/\.md$/, ""), {
          description: front.description || name,
          body: body.trim(),
        })
      }
    }
    if (roleBodies.size) {
      await ctx.agent.transform((editor: any) => {
        if (permissions) editor.update("build", (agent: any) => {
          agent.permissions = mergeRules(permissions,"build",root,agent.permissions)
        })
        if (permissions) {
          const grants = [...baseShell, ...routineShell(false)].map(resource=>({action:"shell",resource,effect:"allow"}))
          for (const id of ["general","explore","plan"]) {
            if (roleBodies.has(id)) continue
            editor.update(id,(agent:any)=>{
              agent.permissions = [...grants, ...(agent.permissions ?? [])]
            })
          }
        }
        for (const [id, role] of roleBodies) {
          editor.update(id, (agent: any) => {
            agent.description = role.description
            agent.mode = "subagent"
            agent.system = role.body + "\nДля диапазона строк используй read(offset, limit), для поиска grep. " +
              "Запускай штатные проверки напрямую, без time, обёрток bash и лишних команд в цепочке. " +
              "При delivery в .opencode/branch-rules.json не пушь ветки задач и не запускай полный набор на задачу: " +
              "проверяй затронутое, укажи SHA сдачи; полная проверка — на финальном кандидате."
            if (permissions) {
              agent.permissions = mergeRules(permissions,id,root,agent.permissions)
            } else if (!projectPermissions && READ_ONLY_ROLES.has(id)) {
              agent.permissions = [
                { action: "read", resource: "*", effect: "allow" },
                { action: "glob", resource: "*", effect: "allow" },
                { action: "grep", resource: "*", effect: "allow" },
                { action: "edit", resource: "*", effect: "deny" },
              ]
            }
          })
        }
      })
    }

    // Register package skills. Project skills are discovered by OpenCode itself.
    const skillsDir = join(pluginRoot, "skills")
    const skillDefs: { id: string; name: string; description: string; path: string; content: string; autoinvoke: boolean }[] = []
    for (const name of readDirNames(skillsDir)) {
      const path = join(skillsDir, name, "SKILL.md")
      if (!existsSync(path)) continue
      const { front, body } = parseFrontmatter(readFileSync(path, "utf8"))
      skillDefs.push({
        id: name,
        name: front.name || name,
        description: front.description || name,
        path,
        content: body.trim(),
        autoinvoke: front["disable-model-invocation"] !== "true",
      })
    }
    if (skillDefs.length) {
      await ctx.skill.transform((editor: any) => {
        for (const skill of skillDefs) {
          editor.add({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            path: skill.path,
            content: skill.content,
            autoinvoke: skill.autoinvoke,
          })
        }
      })
      await ctx.command.transform((editor: any) => {
        for (const skill of skillDefs) {
          editor.add({
            name: `muagba-base/${skill.id}`,
            description: skill.description.slice(0, 160),
            execute: async ({ sessionID, prompt, delivery }: any) => {
              await ctx.session.prompt({
                sessionID,
                text: `Load skill "${skill.id}" and follow it.\n\n${prompt.text}`,
                delivery,
              })
            },
          })
        }
      })
    }

    // Model inventory for setup: provider-neutral, variants and reasoning controls.
    const listModels = async (): Promise<any[]> => {
      const raw: any = await ctx.model.list()
      return Array.isArray(raw) ? raw : (raw?.models ?? raw?.items ?? raw?.data ?? [])
    }
    const splitModelRef = (ref: string) => {
      const withoutVariant = ref.split("#", 1)[0]
      const slash = withoutVariant.indexOf("/")
      const providerID = slash < 0 ? "" : withoutVariant.slice(0, slash)
      const id = slash < 0 ? "" : withoutVariant.slice(slash + 1)
      const hash = ref.indexOf("#")
      const variant = hash < 0 ? undefined : ref.slice(hash + 1)
      return { providerID, id, variant }
    }
    const modelBrief = (model: any) => ({
      ref: `${model.providerID}/${model.id}`,
      providerID: model.providerID,
      id: model.id,
      name: model.name,
      context: model.limit?.context,
      output: model.limit?.output,
      tools: model.capabilities?.tools === true,
      reasoning: model.capabilities?.reasoning,
      variants: (model.variants ?? []).map((variant: any) => variant.id),
      cost: model.cost,
      status: model.status,
    })

    await ctx.tool.transform((editor: any) => {
      editor.add(configurationSetupTool(root, orchestrationDefinitions))
      editor.add({
        name: "muagba_models",
        description:
          "List OpenCode models with context limits, tool support, reasoning controls, variants and cost.",
        input: {
          type: "object",
          properties: {
            toolsOnly: { type: "boolean" },
            provider: { type: "string" },
          },
          additionalProperties: false,
        },
        execute: async (input: any) => {
          const models = await listModels()
          const filtered = models.filter((model: any) => {
            if (model.enabled === false || model.status === "deprecated") return false
            if (model.type && model.type !== "chat") return false
            if (input?.toolsOnly && model.capabilities?.tools !== true) return false
            if (input?.provider && model.providerID !== input.provider) return false
            return true
          })
          return { content: JSON.stringify({ count: filtered.length, models: filtered.map(modelBrief) }) }
        },
      })

      editor.add({
        name: "muagba_roles",
        description: "List muagba roles and the model each role currently resolves to.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => {
          const agents: any = await ctx.agent.list()
          const list = Array.isArray(agents) ? agents : (agents?.agents ?? agents?.data ?? [])
          const roles = list
            .filter((agent: any) => agent.mode === "subagent" || agent.mode === "all")
            .map((agent: any) => ({
              id: agent.id,
              description: agent.description,
              model: agent.model ? `${agent.model.providerID}/${agent.model.id}${agent.model.variant ? "#" + agent.model.variant : ""}` : null,
            }))
          return { content: JSON.stringify({ count: roles.length, roles }) }
        },
      })

      editor.add({
        name: "muagba_check_role",
        description:
          "Check that a role's model reference exists and that the requested variant and tool support are available.",
        input: {
          type: "object",
          properties: {
            role: { type: "string" },
            model: { type: "string" },
          },
          required: ["model"],
          additionalProperties: false,
        },
        execute: async (input: any) => {
          const models = await listModels()
          const { providerID, id, variant } = splitModelRef(String(input.model))
          const model = models.find((m: any) => m.providerID === providerID && m.id === id)
          if (!model) {
            return {
              content: JSON.stringify({ ok: false, reason: `model not found: ${input.model}` }),
            }
          }
          const variants = (model.variants ?? []).map((v: any) => v.id)
          if (variant && !variants.includes(variant)) {
            return {
              content: JSON.stringify({
                ok: false,
                reason: `variant '${variant}' not found; available: ${variants.join(", ") || "(none)"}`,
              }),
            }
          }
          if (model.capabilities?.tools !== true) {
            return {
              content: JSON.stringify({
                ok: false,
                reason: "model does not support tools; a muagba role cannot work with it",
              }),
            }
          }
          return {
            content: JSON.stringify({
              ok: true,
              role: input.role ?? null,
              ref: input.model,
              context: model.limit?.context,
              reasoning: model.capabilities?.reasoning,
            }),
          }
        },
      })
    })

    const managedRun = managed(ctx, root, listModels, !!(permissions || projectPermissions))
    if (managedRun) {
      await ctx.tool.hook("execute.before", (event: any) => {
        managedRun.engine.assertManagedDispatch(event.tool, event.sessionID)
      })
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "muagba-base/routing",
          description: "Пресеты динамической маршрутизации MUAGBA: list, show, use, add, edit, delete",
          execute: async ({ sessionID, prompt, delivery }: any) => {
            await ctx.session.prompt({
              sessionID,
              text: routingCommandPrompt(prompt?.text ?? ""),
              delivery,
            })
          },
        })
      })
    }
    // Worktree-isolated child session. OpenCode has no per-subagent worktree option.
    await ctx.tool.transform((editor: any) => {
      managedRun?.register(editor)
      editor.add({
        name: "muagba_dispatch",
        description:
          "Run a muagba role as a child session. By default the child gets its own git worktree; " +
          "pass feature to name it feature-<key> on branch feature/<key>.",
        input: {
          type: "object",
          properties: {
            agent: { type: "string" },
            prompt: { type: "string" },
            worktree: { type: "boolean" },
            feature: { type: "string" },
            branch: { type: "string" },
            wait: { type: "boolean" },
          },
          required: ["agent", "prompt"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const useWorktree = input.worktree !== false
          let directory: string | undefined
          let worktreeName: string | undefined
          // Имена проверяются до создания: битая ветка не должна оставить
          // дерево, которое никто не найдёт. Источник правил — branch-rules.json.
          let plan
          try {
            plan = planDispatch({
              feature: input.feature ? String(input.feature) : undefined,
              branch: input.branch ? String(input.branch) : undefined,
              agent: String(input.agent),
              projectDir: root,
              pluginRoot,
            })
          } catch (error) {
            if (error instanceof BranchRulesError) throw new Error(`muagba: ${error.message}`)
            throw error
          }
          const feature = plan.feature
          let branch = plan.branch
          if (plan.base && !useWorktree) throw new Error("Для ветки нужно отдельное дерево")
          if (useWorktree) {
            worktreeName = plan.worktree
            const wt = await ctx.worktree.create({ projectID, name: worktreeName })
            directory = wt.directory
            // OpenCode создаёт worktree в detached HEAD. Без именованной ветки
            // коммит исполнителя некуда вливать.
            if (branch) {
              try {
                execFileSync("git", ["-C", directory, "switch", "-c", branch, ...(plan.base ? [plan.base] : [])], { stdio: "ignore" })
              } catch {
                if (plan.base) throw new Error(`Не удалось создать ${branch} от ${plan.base}`)
                try {
                  execFileSync("git", ["-C", directory, "switch", branch], { stdio: "ignore" })
                } catch {
                  throw new Error(`muagba: cannot switch to ${branch} in ${directory}`)
                }
              }
            }
          }
          const verify = await prepareLocation(ctx, root, directory ?? root, input.agent)
          const model = permissions || projectPermissions ? (await ctx.agent.get({agentID:input.agent})).data.model : undefined
          const child = await ctx.session.create({
            parentID: context.sessionID,
            agent: input.agent,
            ...(model ? {model} : {}),
            title: `muagba: ${input.agent}`,
          })
          if (directory) {
            await ctx.session.move({ sessionID: child.id, directory })
          }
          await verify(child, context.sessionID)
          await ctx.session.prompt({ sessionID: child.id, text: input.prompt })
          let waited = false
          if (input.wait) {
            try {
              await (ctx.session as any).wait({ sessionID: child.id })
              waited = true
            } catch {
              // wait is experimental; the parent still receives the report.
            }
          }
          return {
            content: JSON.stringify({
              sessionID: child.id,
              agent: input.agent,
              feature: feature ?? null,
              worktree: directory ?? null,
              branch: branch ?? null,
              waited,
            }),
          }
        },
      })
    })

    const sessions = new Map<string, SessionMeta>()
    const gateBlocks = new Map<string, number>()
    const gateHead = new Map<string, { head: string; green: boolean }>()
    const shells = new Map<string, Map<string, number>>()
    const gateAlways = process.env.MUAGBA_GATE_ALWAYS === "1"
    const gateStop = process.env.MUAGBA_GATE_STOP || ""
    const gateDeferMax = Number(process.env.MUAGBA_GATE_DEFER_MAX_S || 1500)
    const gateTimeoutMs = Math.max(1, Number(process.env.MUAGBA_GATE_TIMEOUT || 1500)) * 1000
    const journalReminder = new Map<string, number>()
    const journalEvery = Number(process.env.MUAGBA_JOURNAL_EVERY || 150_000)
    const invariantsPath = join(agentDir(root), "invariants.md")
    const nightMode = (sessionID?: string) => {
      if (process.env.MUAGBA_MODE !== "night") return false
      if (!sessionID) return true
      const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
      return !existsSync(join(base, "opencode", "muagba-night", "closed", `${sessionID}.json`))
    }
    const nightDenyFiles = [
      join(pluginRoot, "night", "base.json"),
      join(agentDir(main), "night", "settings.json"),
      join(agentDir(root), "night", "settings.json"),
    ]
    const noteMorning = (action: string, resources: string[], sessionID: string, role?: string) => {
      const path = paths?.morning
      if (!path) return
      const label = resources.map(r => /^(?:git|gh|docker) [a-z-]+(?= |$)/.exec(r)?.[0])
        .filter(Boolean).join(", ")
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        appendFileSync(
          path,
          `\n- ${new Date().toISOString()} — ночь: отложено \`${action}\` ${label}; ${role ?? "—"} ${sessionID}; ${root}\n`,
          { mode: 0o600 },
        )
      } catch {
        // Morning report is best-effort.
      }
    }
    let projectRunner: Awaited<ReturnType<typeof registerProjectPermissions>> | undefined
    if (projectPermissions) {
      try {
        projectRunner = await registerProjectPermissions(ctx, { root, main, pluginRoot, policy: projectPermissions,
          night: nightMode, defer: noteMorning })
      } catch {
        invalidPolicy = true
      }
    }
    const controller = new AbortController()
    const syncEnabled = !invalidPolicy && !projectPermissions && existsSync(configFile)
    let mcpDefinitions = new Map()
    if (syncEnabled) await ctx.mcp.transform(editor => {
      mcpDefinitions = new Map(editor.list())
    })
    let syncingPermissions = false
    let refreshRequested = false
    const refreshPermissions = async () => {
      if (!syncEnabled || controller.signal.aborted) return
      refreshRequested = true
      if (syncingPermissions) return
      syncingPermissions = true
      try {
        while (refreshRequested && !controller.signal.aborted) {
          refreshRequested = false
          const [plugins, mcp] = await Promise.all([ctx.plugin.list(),ctx.mcp.list()])
          if (controller.signal.aborted) return
          // A reload reconnects MCP servers. Do not write a temporary policy
          // while a server is connecting: that edit would trigger another reload.
          if (mcp.data.some(server => server.status.status === "pending")) return
          const sources = collectPermissionSources(root,plugins.data,mcp.data,mcpDefinitions)
          const changed = syncPermissions(configFile,configTemplate,sources)
          compiledPermissions = hasCompiledPermissions(configFile)
          if (changed) logEvent("permissions_sync",{sources:sources.map(source=>source.name)})
        }
      } catch {
        logEvent("permissions_sync_failed",{message:"Не удалось обновить разрешения; существующий файл сохранён."})
      } finally {
        syncingPermissions = false
      }
    }

    const lastAssistantText = async (sessionID: string): Promise<string> => {
      try {
        const messages: any = await ctx.session.context({ sessionID })
        const list = Array.isArray(messages) ? messages : (messages?.messages ?? [])
        for (let i = list.length - 1; i >= 0; i--) {
          const message = list[i]
          if (message?.role !== "assistant") continue
          const parts = message.parts ?? message.content ?? []
          if (typeof parts === "string") return parts
          if (Array.isArray(parts)) {
            return parts
              .filter((part: any) => part?.type === "text")
              .map((part: any) => part.text)
              .join("\n")
          }
        }
      } catch {
        // Context shape may change; gate remains best-effort.
      }
      return ""
    }

    const gateSession = async (sessionID: string, meta: SessionMeta, location: string) => {
      if (invalidPolicy || (projectPermissions && (!projectRunner || location !== root))) return
      const event = meta.parentID ? "SubagentStop" : "Stop"
      const state = treeState(location)

      if (!gateAlways) {
        if (greenKeys(location)[state.key]) {
          logEvent("gate", { session_id: sessionID, decision: "cached", key: state.key.slice(0, 12) })
          return
        }
        const active = [...(shells.get(sessionID)?.values() ?? [])]
        if (event === "Stop" && active.some((started) => Date.now() - started < gateDeferMax * 1000)) {
          logEvent("gate", { session_id: sessionID, decision: "deferred", shells: active.length })
          return
        }
        if (gateStop === "commit" && !meta.parentID) {
          const known = gateHead.get(sessionID)
          if (known && known.head === state.head) {
            if (!state.dirty && known.green) {
              logEvent("gate", { session_id: sessionID, decision: "skipped_head" })
              return
            }
            if (state.dirty) {
              logEvent("gate", { session_id: sessionID, decision: "skipped_midtask" })
              return
            }
          }
        }
      }

      const result = await runGate(location, event, gateTimeoutMs, projectRunner)
      const failure = result.ok ? undefined : recordGateFailure(location, result, state.head)
      const diagnostic = failure ? {
        output_tail: failure.outputTail.slice(-400),
        output_log: failure.logPath,
      } : {}
      if (result.timedOut) {
        logEvent("gate", {
          session_id: sessionID,
          decision: "timeout",
          duration_ms: result.durationMs,
          code: result.code,
          ...diagnostic,
        })
        return
      }
      const record = {
        session_id: sessionID,
        agent: meta.agent,
        decision: result.ok ? "pass" : "block",
        duration_ms: result.durationMs,
        code: result.code,
        ...diagnostic,
      }
      logEvent("gate", record)
      if (result.ok) {
        markGreen(location, state.key)
        gateHead.set(sessionID, { head: state.head, green: true })
        return
      }
      unmarkGreen(location, state.key)
      gateHead.set(sessionID, { head: state.head, green: false })

      const text = await lastAssistantText(sessionID)
      if (looksLikeQuestion(text)) {
        logEvent("gate", { session_id: sessionID, decision: "released_on_question" })
        return
      }

      const blocks = (gateBlocks.get(sessionID) ?? 0) + 1
      gateBlocks.set(sessionID, blocks)
      if (blocks > 8) {
        logEvent("gate", { session_id: sessionID, decision: "released_on_limit" })
        return
      }
      const log = failure?.logPath ? `Полный вывод: ${failure.logPath}\n\n` : ""
      await ctx.session.prompt({
        sessionID,
        delivery: "queue",
        text:
          `muagba gate (${event}): проверка красная. Ход не закрыт.\n\n` +
          `Почини и заканчивай снова.\n\n${log}Последние строки проверки:\n\n` +
          "```\n" +
          (failure?.outputTail || "(вывод пуст)") +
          "\n```",
      })
    }

    void (async () => {
      try {
        for await (const e of ctx.event.subscribe({ signal: controller.signal })) {
          if (e.type === "plugin.updated" || e.type === "mcp.status.changed" || e.type === "config.updated")
            void refreshPermissions()
          const data: any = (e as any).data ?? {}
          if (managedRun && data.sessionID) {
            try {
              managedRun.engine.collect(e)
              if (e.type === "session.execution.failed" || e.type === "session.execution.interrupted")
                managedRun.engine.finish(data.sessionID, "failed", e.type)
            } catch (error) {
              logEvent("managed_error", { session_id: data.sessionID, error: String(error) })
            }
          }
          if (e.type === "session.created") {
            if (data.projectID !== projectID) continue
            const meta: SessionMeta = {
              parentID: data.parentID,
              agent: data.agent,
              projectID: data.projectID,
              location: data.location?.directory,
            }
            sessions.set(data.sessionID, meta)
            logEvent("agent_start", {
              session_id: data.sessionID,
              parent_id: data.parentID,
              agent_type: data.agent,
              model: data.model,
            })
            if (data.parentID) {
              logEvent("SubagentStart", {
                agent_id: data.sessionID,
                agent_type: data.agent,
                session_id: data.parentID,
                model: data.model,
              })
            }
            try {
              if (existsSync(invariantsPath)) {
                const invariants = readFileSync(invariantsPath, "utf8").trim()
                if (invariants) {
                  await ctx.session.instructions.entry.put({
                    sessionID: data.sessionID,
                    key: "muagba-invariants",
                    value: invariants,
                  })
                }
              }
            } catch {
              // Invariants are best-effort; AGENTS.md still carries the project rules.
            }
            try {
              if (guardsOff(root)) {
                await ctx.session.instructions.entry.put({
                  sessionID: data.sessionID,
                  key: "muagba-guards-off",
                  value:
                    "⚠ Ограничения агентов muagba сняты человеком: protect-paths, guard-bash, " +
                    "heavy_guard, frame_lock и гейт не действуют. Вернуть — человек: " +
                    "! ./.opencode/guards on",
                })
              } else {
                await ctx.session.instructions.entry.remove({
                  sessionID: data.sessionID,
                  key: "muagba-guards-off",
                })
              }
            } catch {
              // Session instructions may not be ready yet; the marker still disables hooks.
            }
            try {
              if (nightMode(data.sessionID)) {
                await ctx.session.instructions.entry.put({
                  sessionID: data.sessionID,
                  key: "muagba-night",
                  value:
                    "Ночной режим: человека нет до утра. Всё, что требует его — вопрос или " +
                    "действие сверх утверждённого на подготовке, — получит отказ и попадёт в " +
                     "утреннем журнале (morning.md). Обратимое реши по умолчанию с «Спросить: да», " +
                    "необратимое отложи и возьми следующую независимую задачу.",
                })
              } else {
                const today = new Date().toISOString().slice(0, 10)
                let approved: any = null
                for (const file of [
                  join(agentDir(root), "night", "approved.json"),
                  join(root, ".opencode", "night", "approved.json"),
                ]) {
                  if (!existsSync(file)) continue
                  try {
                    const data: any = JSON.parse(readFileSync(file, "utf8"))
                    if (data.date === today) approved = data
                  } catch {
                    // ignore
                  }
                }
                if (approved) {
                  await ctx.session.instructions.entry.put({
                    sessionID: data.sessionID,
                    key: "muagba-night",
                    value:
                      "Подготовка к ночи на сегодня есть, но эта сессия запущена без лаунчера — " +
                      "ночной режим НЕ действует: вопросы и подтверждения будут ждать человека.",
                  })
                } else {
                  await ctx.session.instructions.entry.remove({
                    sessionID: data.sessionID,
                    key: "muagba-night",
                  })
                }
              }
            } catch {
              // Instructions are best-effort.
            }
            try {
              if (versionWarning) {
                await ctx.session.instructions.entry.put({
                  sessionID: data.sessionID,
                  key: "muagba-version",
                  value: versionWarning,
                })
              }
            } catch {
              // Version warning is best-effort.
            }
            try {
              if (syncReport) {
                await ctx.session.instructions.entry.put({
                  sessionID: data.sessionID,
                  key: "muagba-sync",
                  value: `Каркас muagba обновлён в проекте:\n${syncReport}`,
                })
              }
            } catch {
              // Sync report is best-effort.
            }
            continue
          }

          if (e.type === "session.shell.started" || e.type === "session.shell.ended") {
            const sessionID = data.sessionID as string
            const meta = sessions.get(sessionID)
            if (!meta || meta.projectID !== projectID) continue
            const shell = data.shell ?? {}
            if (!shell.id) continue
            if (e.type === "session.shell.started") {
              if (!shells.has(sessionID)) shells.set(sessionID, new Map())
              shells.get(sessionID)!.set(shell.id, Number(shell.time?.started ?? Date.now()))
              logEvent("shell_started", {
                session_id: sessionID,
                agent_type: meta.agent,
                shell_id: shell.id,
              })
            } else {
              shells.get(sessionID)?.delete(shell.id)
              if (shells.get(sessionID)?.size === 0) shells.delete(sessionID)
              logEvent("shell_ended", {
                session_id: sessionID,
                agent_type: meta.agent,
                shell_id: shell.id,
                exit: shell.exit,
              })
              const duration = Number(shell.time?.completed ?? 0) - Number(shell.time?.started ?? 0)
              if (duration >= Number(process.env.MUAGBA_SLOW_MS || 60_000)) {
                logEvent("slow", { session_id: sessionID, duration_ms: duration })
              }
            }
            continue
          }

          if (e.type === "session.execution.succeeded") {
            const sessionID = data.sessionID as string
            let info: any = null
            try {
              info = await ctx.session.get({ sessionID })
            } catch {
              continue
            }
            if (process.env.MUAGBA_DEBUG) {
              logEvent("debug_execution", {
                session_id: sessionID,
                info_project: info?.projectID,
                plugin_project: projectID,
                info_location: info?.location?.directory,
              })
            }
            if (info?.projectID !== projectID) continue
            const known = sessions.get(sessionID) ?? {}
            const meta: SessionMeta = {
              ...known,
              parentID: info?.parentID ?? known.parentID,
              agent: info?.agent ?? known.agent,
              location: info?.location?.directory ?? known.location ?? root,
            }
            logEvent("turn", {
              cwd: meta.location,
              session_id: sessionID,
              parent_id: meta.parentID,
              agent_type: meta.agent,
              model: info?.model,
              tokens: info?.tokens,
              cost: info?.cost,
            })
            if (meta.parentID) {
              logEvent("SubagentStop", {
                agent_id: sessionID,
                agent_type: meta.agent,
                session_id: meta.parentID,
                model: info?.model,
                tokens: info?.tokens,
              })
            }
            if (managedRun && meta.parentID) {
              try {
                if (await managedRun.complete(sessionID, info)) continue
              } catch (error) {
                logEvent("managed_error", { session_id:sessionID, error:String(error) })
                continue
              }
            }
            if (meta.parentID && !IMPLEMENTER_ROLES.has(String(meta.agent))) continue
            await gateSession(sessionID, meta, meta.location || root)
            continue
          }

          if (e.type === "permission.asked") {
            const sessionID = data.sessionID as string
            const meta = sessions.get(sessionID)
            const origin = await ctx.session.get({sessionID}).catch(() => undefined)
            if (!origin || origin.projectID !== projectID) continue
            const action = String(data.action ?? "")
            const resources = (data.resources ?? []).map(String)
            // preflight считает ожидания по `tool`/`class` (как log-wait.sh):
            // shell — это Bash, вопрос — AskUserQuestion. Иначе простой
            // автономной работы в отчёте не виден.
            const tool = action === "shell" ? "Bash" : action === "question" ? "AskUserQuestion" : action
            let klass: string | undefined
            if (tool === "Bash" && resources.length) {
              const classes: string[] = []
              for (const resource of resources) {
                const result = await runScript(join(pluginRoot, "scripts", "shell_split.py"), {
                  cwd: root,
                  input: resource,
                  env: { MUAGBA_PROJECT_DIR: root, MUAGBA_PLUGIN_ROOT: pluginRoot },
                  timeoutMs: 5_000,
                })
                const value = result.code === 0 ? result.stdout.trim() : ""
                if (value) classes.push(value)
              }
              klass = [...new Set(classes)].join("+").slice(0, 200) || undefined
            }
            const envNames = action === "shell" ? [...new Set(resources.flatMap(environmentNames))] : []
            logEvent("wait", {
              ...(envNames.length ? { env_names: envNames } : {}),
              session_id: sessionID,
              request_id: data.id,
              call_id: data.source?.id,
              agent_type: origin.agent ?? meta?.agent,
              tool,
              ...(klass ? { class: klass } : {}),
              action,
            })
            continue
          }

          if (e.type === "session.compaction.ended") {
            if (data.sessionID) {
              const info = await ctx.session.get({sessionID: data.sessionID}).catch(() => undefined)
              if (!info || info.projectID !== projectID) continue
              const cwd = e.location?.directory ?? info.location?.directory ?? root
              logEvent("compact", { cwd, session_id: data.sessionID, reason: data.reason, tokens: data.tokens })
              if (typeof data.text === "string") {
                try {
                  archiveCompaction(cwd, data.sessionID, e.id, data.text)
                } catch {
                  logEvent("compact_archive_failed", {cwd, session_id: data.sessionID})
                }
              }
              try {
                await ctx.session.instructions.entry.remove({
                  sessionID: data.sessionID,
                  key: "muagba-journal",
                })
                journalReminder.delete(data.sessionID)
                if (existsSync(invariantsPath)) {
                  const invariants = readFileSync(invariantsPath, "utf8").trim()
                  if (invariants) {
                    await ctx.session.instructions.entry.put({
                      sessionID: data.sessionID,
                      key: "muagba-invariants",
                      value: invariants,
                    })
                  }
                }
                // Эквивалент журнала после сжатия: агент обязан перечитать
                // последнюю запись, а не продолжать по выжимке.
                if (existsSync(join(root, "docs", "journal"))) {
                  await ctx.session.instructions.entry.put({
                    sessionID: data.sessionID,
                    key: "muagba-journal",
                    value:
                      "После сжатия перечитай последнюю запись в `docs/journal/` — " +
                      "что сделано, что осталось, следующий шаг — и продолжи с него.",
                  })
                }
              } catch {
                // Instructions are best-effort.
              }
            }
            continue
          }

          if (e.type === "session.usage.updated") {
            const sessionID = data.sessionID as string
            const meta = sessions.get(sessionID)
            if (!meta || meta.projectID !== projectID) continue
            const used = Number(data.tokens?.input ?? 0) + Number(data.tokens?.cache?.read ?? 0)
            if (used < journalEvery) continue
            if (!existsSync(join(root, "docs", "journal"))) continue
            const last = journalReminder.get(sessionID) ?? 0
            if (Date.now() - last < 60_000) continue
            try {
              await ctx.session.instructions.entry.put({
                sessionID,
                key: "muagba-journal",
                value:
                  `Контекст вырос до ~${Math.round(used / 1000)}k токенов. ` +
                  "Обнови `docs/journal/`: что сделано, что осталось, следующий шаг.",
              })
              journalReminder.set(sessionID, Date.now())
              logEvent("journal_reminder", { session_id: sessionID, used })
            } catch {
              // Instructions are best-effort.
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) logEvent("plugin_error", { error: String(error) })
      }
    })()

    // Wait until setup has returned; extension registries can be incomplete
    // while OpenCode is still activating plugins for this Location.
    setImmediate(() => void refreshPermissions())
    return () => controller.abort()
  },
})
