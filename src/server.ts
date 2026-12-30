import { Plugin } from "@opencode/plugin"
import { execFileSync } from "node:child_process"
import { criteriaRun, criteriaTool } from "./orchestration/criteria.ts"
import { journalAfterCompaction, journalKey, journalNotice } from "./orchestration/journal.ts"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { agentDir, guardsOff, whenGuarded, watchGuards, PLUGIN_ROOT } from "./config"
import { runtimePaths } from "./shared/runtime-paths.ts"
import { prepareWorktreeEnv } from "./shared/worktree-env.ts"
import { usageService } from "./usage/service.ts"
import { archiveCompaction } from "./context/compaction-archive.ts"
import { configurationSetupTool } from "./configuration/setup.ts"
import { projectConfigurationProposal } from "./updates/project-configuration.ts"
import { planFrame } from "./updates/frame.ts"
import { withChecksSetup } from "./checks/setup.ts"
import { orchestrationDefinitions } from "./orchestration/configuration.ts"
import { runScript } from "./adapter"
import { projectRoot } from "./permissions"
import { loadProjectPolicy, applyProfile } from "./permissions/project-policy.ts"
import { operationChecks } from "./permissions/operation-checks.ts"
import { activeTemplate } from "./permissions/update.ts"
import { registerConnectionPermissions } from "./permissions/connection-hooks.ts"
import { createLaunchProfiles } from "./permissions/launch-profile.ts"
import { permissionService } from "./permissions/service.ts"
import { recoverPermissions, registerPermissionUpdate } from "./permissions/update-command.ts"
import { registerPipeline } from "./diagnostics/pipeline-command.ts"
import { startupNotice } from "./diagnostics/readiness.ts"
import { registerProjectPermissions } from "./project-permission-hooks"
import { guardShell, policyHook, registerGuardControl } from "./permissions/guard-control.ts"
import { environmentNames } from "./policy"
import { BranchRulesError, dispatchForLocation } from "./branches"
import { directDispatch, managed } from "./managed"
import { routingCommandPrompt } from "./routing-admin"
import { prepareLocation } from "./location-policy"
import { Progress } from "./progress-rpc"
import { progressSource, readTaskProgress } from "./task-progress"
import { assignmentStore, readerFor } from "./progress/narta.ts"
import { collectMonitor } from "./progress/source.ts"
import {
  looksLikeQuestion,
  recordGateFailure,
  runGate,
  shouldGateSession,
  treeState,
} from "./gate"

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
    let recoveryFailed = false
    try { recoverPermissions(main) } catch { recoveryFailed = true }
    const configTemplate = readFileSync(join(PLUGIN_ROOT,"template/opencode.jsonc"),"utf8")
    const templatePermissions = activeTemplate(main,configTemplate)
    let projectPermissions: ReturnType<typeof loadProjectPolicy> | undefined
    let invalidPolicy = recoveryFailed
    let invalidReason = "recovery"
    try {
      projectPermissions = loadProjectPolicy(main)
    } catch { invalidReason = "permissions.json"; invalidPolicy = true }
    const projectID = ctx.location.project?.id
    const pluginRoot = PLUGIN_ROOT
    const assignments = assignmentStore(readerFor(main))
    await ctx.tool.hook("execute.after", assignments.observe)
    await ctx.rpc.register(Progress, {
      snapshot: async (input) => {
        const { sessionID, feature, links, monitor } = input as {
          sessionID: string; feature?: string; links?: string[]; monitor?: boolean
        }
        if (feature !== undefined && !/^\d{3}$/.test(feature)) return { progress: null }
        let session = await ctx.session.get({ sessionID }).catch(() => undefined)
        if (!session || (projectID ? session.projectID !== projectID : session.location?.directory !== root)) {
          return { progress: null }
        }
        const current = session
        while (session.parentID) {
          const parent = await ctx.session.get({ sessionID: session.parentID }).catch(() => undefined)
          if (!parent || (projectID ? parent.projectID !== projectID : parent.location?.directory !== root)) {
            return { progress: null }
          }
          session = parent
        }
        const directory = session.location?.directory ?? root
        const source = progressSource(directory)
        const cards = await assignments.snapshot(sessionID, source.runs, links, source.usage)
        const delegated = session.id !== sessionID && source.runs.some(run => run.coordinator === session.id && run.narta)
        const progress = cards.length || delegated ? null : readTaskProgress(directory, session.id, feature, source)
        return {
          progress, ...(cards.length ? { assignments: cards } : {}),
          ...(monitor ? { monitor: await collectMonitor(current, source, cards, progress, root,
            query => ctx.session.list(query), usage?.monitor, main) } : {}),
        }
      },
    })
    const logEvent = (event: string, extra: Record<string, unknown> = {}) => {
      const cwd = typeof extra.cwd === "string" ? extra.cwd : root
      const record = {
        ts: new Date().toISOString(),
        event,
        ...extra,
        cwd,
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
    if (recoveryFailed) logEvent("permissions_update",{source:"auto",result:"recovery_failed"})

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

    // Project data lives in .opencode; scripts can still be called with this env.
    await ctx.shell.hook("create.before", (event: any) => {
      guardShell(event, root, pluginRoot)
      event.env.MUAGBA_PLUGIN_ROOT = pluginRoot
      event.env.MUAGBA_PROJECT_DIR = root
      event.env.MUAGBA_DIR = agentDir(root)
    })

    const sessions = new Map<string, SessionMeta>()
    const connection = !invalidPolicy ? await registerConnectionPermissions(ctx, root, main, templatePermissions) : undefined
    const launch = createLaunchProfiles(main, process.env.MUAGBA_MODE,
      join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "muagba-night", "closed"),
      async sessionID => ctx.session.get({sessionID}))
    const nightMode = launch.isNight
    const policy = await permissionService(ctx, {
      root, main, paths, connection, night:nightMode, session:id => sessions.get(id),
      binding:id => managedRun?.engine.binding(id), usage:() => usage, defer: noteMorning,
    })
    const profile = policy.layers ? undefined : launch.restriction
    if (policy.invalid) {invalidReason = "layers"; invalidPolicy = true}
    await registerGuardControl(ctx, root)
    await ctx.tool.hook("execute.before", policyHook(root, () => {
      if (invalidPolicy) throw Error(`MUAGBA: проверьте настройки разрешений и выполните /reload (${invalidReason})`)
    }))
    await ctx.permission.hook("evaluate", policyHook(root, event => {
      if (invalidPolicy) event.effect = "deny"
    }))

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
        const disabled = guardsOff(root)
        if (!disabled && projectPermissions) applyProfile(editor, projectPermissions, root, roleBodies.keys())
        for (const [id, role] of roleBodies) {
          editor.update(id, (agent: any) => {
            agent.description = role.description
            agent.mode = "subagent"
            agent.system = role.body + "\nПри delivery в .opencode/branch-rules.json не пушь ветки задач и не запускай полный набор на задачу: " +
              "проверяй затронутое, укажи SHA сдачи; полная проверка — на финальном кандидате."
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
      editor.add(configurationSetupTool(root, orchestrationDefinitions, withChecksSetup))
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

    const managedRun = managed(ctx, root, listModels, !!projectPermissions, main)
    const criteria = criteriaTool(ctx, root, (input, sid) => criteriaRun(managedRun?.engine,input,sid))
    await ctx.tool.hook("execute.after", criteria.observe)
    await ctx.tool.hook("execute.before", criteria.before)
    await ctx.session.hook?.("context", criteria.instruct)
    const usage = paths && (paths.journal || managedRun) ? usageService({
      root, paths, projectID, models:listModels, engine:managedRun?.engine,
      session: sessionID => ctx.session.get({sessionID}),
      warn: operation => {
        logEvent("usage_error", {operation})
        if (!paths?.journal) console.warn(`MUAGBA: usage ${operation} failed`)
      },
    }) : undefined
    if (usage) {
      await ctx.tool.hook("execute.after", usage.tracker.observe)
      await ctx.session.hook?.("model.request", async ({sessionID, agent, model, kind}) => {
        await usage.request({sessionID, agent, model, kind})
      })
    }
    const direct = directDispatch(ctx, root, managedRun?.engine)
    if (managedRun) {
      await ctx.tool.hook("execute.before", whenGuarded(root, managedRun.before))
      await ctx.session.hook?.("context", managedRun.instruct)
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
      criteria.register(editor)
      if (usage) editor.add(usage.tool)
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
        execute: (input: any, context: any) => direct.run(async prompt => {
          const useWorktree = input.worktree !== false
          let directory: string | undefined
          let worktreeName: string | undefined
          // Имена проверяются до создания: битая ветка не должна оставить
          // дерево, которое никто не найдёт. Источник правил — branch-rules.json.
          let plan
          try {
            plan = dispatchForLocation({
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
          const model = projectPermissions ? (await ctx.agent.get({agentID:input.agent})).data.model : undefined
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
          await prompt(child.id, input.prompt)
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
        }),
      })
    })

    const gateBlocks = new Map<string, number>()
    const gateHead = new Map<string, string>()
    const shells = new Map<string, Map<string, number>>()
    const gateAlways = process.env.MUAGBA_GATE_ALWAYS === "1"
    const gateStop = process.env.MUAGBA_GATE_STOP || ""
    const gateDeferMax = Number(process.env.MUAGBA_GATE_DEFER_MAX_S || 1500)
    const gateTimeoutMs = Math.max(1, Number(process.env.MUAGBA_GATE_TIMEOUT || 1500)) * 1000
    const journalReminder = new Map<string, number>()
    const journalEvery = Number(process.env.MUAGBA_JOURNAL_EVERY || 150_000)
    const invariantsPath = join(agentDir(root), "invariants.md")
    async function auditDirectory(sessionID: string) {
      const info = await ctx.session.get({sessionID}).catch(() => undefined)
      if (info) return info.projectID === projectID ? info.location?.directory : undefined
      const session = sessions.get(sessionID)
      if (session?.projectID === projectID) return session?.location
    }

    function noteMorning(action: string, resources: string[], sessionID: string, role?: string) {
      const label = resources.map(r => /^(?:git|gh|docker) [a-z-]+(?= |$)/.exec(r)?.[0])
        .filter(Boolean).join(", ")
      void auditDirectory(sessionID).then(cwd => {
        if (!cwd) return
        const path = cwd === root ? paths?.morning : runtimePaths(cwd).morning
        if (!path) return
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        appendFileSync(
          path,
          `\n- ${new Date().toISOString()} — ночь: отложено \`${action}\` ${label}; ${role ?? "—"} ${sessionID}; ${cwd}\n`,
          { mode: 0o600 },
        )
      }).catch(() => undefined) // An audit write cannot affect authorization.
    }
    if (projectPermissions) {
      try {
        await registerProjectPermissions(ctx, { root, main, pluginRoot, policy: projectPermissions,
          checks: operationChecks(pluginRoot,root),
          nativeShellAssertion:true, template: templatePermissions,
          night: nightMode, profile, connection:policy.guard, defer: noteMorning, monitor: policy.monitor })
      } catch {
        invalidReason = "permission hooks"
        invalidPolicy = true
      }
    }
    const controller = new AbortController()
    await registerPipeline(ctx,root,main,id=>invalidPolicy || nightMode(id),controller.signal,listModels,async()=>{
      const agents:any=await ctx.agent.list()
      const list=Array.isArray(agents)?agents:agents?.agents??agents?.data
      return list.filter((a:any)=>a.mode==="subagent"&&Array.isArray(a.permissions)).map((a:any)=>a.id)
    })
    const notice = startupNotice(root,main)
    const showReadiness = async (sessionID:string) => {
      if (controller.signal.aborted || await nightMode(sessionID)) return
      await notice(text=>ctx.session.synthetic({sessionID,text,description:text,resume:false}))
    }
    watchGuards(root, () => ctx.agent.reload(), controller.signal)
    const notifyUpdate = await registerPermissionUpdate(ctx,{
      root,main,pluginRoot,inventory:connection?.inventory,night:nightMode,log:logEvent,signal:controller.signal,
      configuration: async () => projectConfigurationProposal(main,await listModels()),
      afterUpdate: showReadiness,
      frame: () => planFrame(main,pluginRoot),
    })
    const showPermissionUpdate = (sessionID:string) => {
      if (guardsOff(root)) return
      void notifyUpdate(sessionID).catch(()=>logEvent("permissions_update",{result:"notification_failed"}))
    }
    await ctx.session.hook("prompt", async ({sessionID}) => {
      await prepareWorktreeEnv(root, main)
      showPermissionUpdate(sessionID)
    })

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
      if (guardsOff(location)) return
      if (invalidPolicy || location !== root) return
      const event = meta.parentID ? "SubagentStop" : "Stop"
      const state = treeState(location)

      if (!gateAlways) {
        const active = [...(shells.get(sessionID)?.values() ?? [])]
        if (event === "Stop" && active.some((started) => Date.now() - started < gateDeferMax * 1000)) {
          logEvent("gate", { session_id: sessionID, decision: "deferred", shells: active.length })
          return
        }
        if (gateStop === "commit" && !meta.parentID) {
          const known = gateHead.get(sessionID)
          if (known && known === state.head && state.dirty) {
            logEvent("gate", { session_id: sessionID, decision: "skipped_midtask" })
            return
          }
        }
      }

      const result = await runGate(location, event, gateTimeoutMs)
      if (result.skipped) {
        logEvent("gate", {session_id:sessionID,decision:"skipped",reason:result.output.slice(-400)})
        return
      }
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
      gateHead.set(sessionID, state.head)
      if (result.ok) return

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
          const data: any = (e as any).data ?? {}
          if (usage && data.sessionID) {
            try { void usage.record(e) } catch { logEvent("usage_error", {operation:"collect"}) }
          }
          if (data.sessionID && ["session.execution.failed","session.execution.interrupted",
              "session.execution.succeeded","session.deleted"].includes(e.type))
            await direct.finish(data.sessionID).catch(error =>
              logEvent("dispatch_error", { session_id:data.sessionID, error:String(error) }))
          if (managedRun && data.sessionID) {
            try {
              // Keep the legacy stream consumed by task-progress and engine.stats.
              if (e.location?.directory === root &&
                  (e.type.startsWith("session.step.") || e.type === "session.compaction.ended"))
                managedRun.engine.collect(e)
              if (e.type === "session.execution.failed" || e.type === "session.execution.interrupted")
                await managedRun.failed(data.sessionID, e.type)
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
            if (!data.parentID && meta.location === root) {
              showPermissionUpdate(data.sessionID)
              void showReadiness(data.sessionID).catch(()=>logEvent("readiness",{result:"notification_failed"}))
            }
            logEvent("agent_start", {
              cwd: e.location?.directory ?? meta.location,
              session_id: data.sessionID,
              parent_id: data.parentID,
              agent_type: data.agent,
              model: data.model,
            })
            if (data.parentID) {
              logEvent("SubagentStart", {
                cwd: e.location?.directory ?? meta.location,
                agent_id: data.sessionID,
                agent_type: data.agent,
                session_id: data.parentID,
                model: data.model,
              })
            }
            try {
              await ctx.session.instructions.entry.put({
                sessionID: data.sessionID, key: "muagba-tools",
                value: readFileSync(join(pluginRoot, "src/context/tools.md"), "utf8").trim(),
              })
            } catch {
              console.warn("MUAGBA: не удалось подключить инструкцию по инструментам")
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
                    "⚠ Все ограничения MUAGBA сняты в этом дереве. Вернуть: " +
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
              if (await nightMode(data.sessionID)) {
                await ctx.session.instructions.entry.put({
                  sessionID: data.sessionID,
                  key: "muagba-night",
                  value:
                    "Ночной режим: человека нет до утра. Всё, что требует его — вопрос или " +
                    "действие сверх утверждённого на подготовке, — получит отказ и попадёт в " +
                    "утренний журнал (morning.md). Обратимое реши по умолчанию с «Спросить: да», " +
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
              location: info?.location?.directory ?? e.location?.directory ?? known.location ?? root,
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
                cwd: meta.location,
                agent_id: sessionID,
                agent_type: meta.agent,
                session_id: meta.parentID,
                model: info?.model,
                tokens: info?.tokens,
              })
            }
            if (meta.parentID) {
              try {
                const runner = managedRun ?? (!invalidPolicy
                  ? managed(ctx, root, listModels, !!projectPermissions, main) : undefined)
                if (await runner?.complete(sessionID, info)) continue
              } catch (error) {
                logEvent("managed_error", { session_id:sessionID, error:String(error) })
                continue
              }
            }
            if (!shouldGateSession(meta)) continue
            await gateSession(sessionID, meta, meta.location || root)
            continue
          }

          if (e.type === "permission.asked" || e.type === "permission.replied") {
            const sessionID = data.sessionID as string
            const meta = sessions.get(sessionID)
            const origin = await ctx.session.get({sessionID}).catch(() => undefined)
            if (!origin || origin.projectID !== projectID) continue
            policy.monitor.observe(e)
            if (e.type === "permission.replied") continue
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
              cwd: e.location?.directory ?? origin.location?.directory ?? meta?.location,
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
                  key: journalKey,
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
                    key: journalKey,
                    value: journalAfterCompaction,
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
                key: journalKey,
                value: journalNotice(Math.round(used / 1000)),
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
    return () => controller.abort()
  },
})
