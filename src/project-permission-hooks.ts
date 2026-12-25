import { execFileSync } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { runScript, type RunOptions } from "./adapter.ts"
import { shellParts } from "./policy.ts"
import { isRoutineShell } from "./routine-shell.ts"
import type { ResolveConnection } from "./permissions/connection-hooks.ts"
import { connectionPolicyDir } from "./permissions/connection-rules.ts"
import type { IsNight, ProfileEffect } from "./permissions/launch-profile.ts"
import {
  fileOperations, isInside, permissionsFile, projectEffect, protectedPathFile, protectedPaths,
  scopedPath, userFileInstruction, type ProjectPermissions,
} from "./project-permissions.ts"

const fileReads = new Set(["read", "glob", "grep"])
const fileWrites = new Set(["edit", "write", "patch"])
const localTools = new Set(["execute", ...fileReads, ...fileWrites])
const approval = "muagba_project_operation"

const key = (session: string, call: { id?: string; messageID?: string }) =>
  JSON.stringify([session, call.messageID, call.id])

export async function registerProjectPermissions(ctx: any, options: {
  root: string
  main: string
  pluginRoot: string
  policy: ProjectPermissions
  night: IsNight
  profile?: ProfileEffect
  connection?: ResolveConnection
  defer: (tool: string, resources: string[], sessionID: string, role?: string) => void
}) {
  const { root, main, pluginRoot, policy, night, profile, connection, defer } = options
  const admitted = new Map<string, boolean>()
  const nativePrompts = new Map<string, number>()
  const instructions = new Map<string, NonNullable<ReturnType<typeof userFileInstruction>>>()
  const protectedFiles = protectedPaths(root, main)
  const common = root === main ? undefined : join(main, ".git")
  const settings = [permissionsFile, protectedPathFile, "opencode.json", "opencode.jsonc",
    ".opencode/opencode.json", ".opencode/opencode.jsonc",
    ...(common ? [".git"] : [".git/config", ".git/config.worktree"])].map(path => join(root, path))
  const settingsDirs = [".opencode/plugins", ".git/hooks", connectionPolicyDir].map(path => join(root, path))
  const managedSettings = (path: string) => settings.includes(path) || settingsDirs.some(dir => isInside(dir, path))
  const deny = (reason: string): never => { throw new Error(`MUAGBA: ${reason}`) }
  async function resolveEffect(tool: string, resources: string[], fallback: "allow" | "ask", command?: string) {
    const integration = await connection?.(tool, resources)
    const configured = projectEffect(policy, tool, command, integration?.effect ?? fallback)
    if (configured === "deny") return configured
    const restricted = profile?.(tool, resources)?.effect
    if (restricted === "deny") return restricted
    if (integration?.authoritative && (integration.effect === "deny" ||
        (integration.effect === "ask" && configured === "allow"))) return integration.effect
    return restricted === "ask" ? restricted : configured
  }
  const toolKey = (sessionID: string, call: Parameters<typeof key>[1], tool: string) =>
    JSON.stringify([key(sessionID, call), tool])
  const nativeKey = (sessionID: string, call: Parameters<typeof key>[1], tool: string, input: unknown) =>
    JSON.stringify([toolKey(sessionID, call, tool), input])
  // Extra runtimes are provisioned by the OpenCode service owner, never by
  // a task checkout. This is for installed tools and dependencies, not credentials.
  const runtimePaths: unknown = JSON.parse(process.env.MUAGBA_SANDBOX_READONLY ?? "[]")
  if (!Array.isArray(runtimePaths) || runtimePaths.some(path => typeof path !== "string" ||
      !isAbsolute(path) || realpathSync(path) !== path || !statSync(path).isDirectory() ||
      isInside(path, root) || isInside(path, main) || isInside(root, path)))
    deny("проверьте MUAGBA_SANDBOX_READONLY в окружении сервиса")

  await ctx.session.hook("prompt", async (event: any) => {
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

  await ctx.tool.hook("execute.before", async (event: any) => {
    const { tool, sessionID, input = {} } = event
    const isNight = await night(sessionID)
    if (tool === "opencode_session_move" || tool === "opencode_worktree_create")
      deny("рабочий каталог назначения меняет координатор")
    if (tool === "opencode_worktree_remove" &&
        (root === main || input.directory !== root || input.force))
      deny("можно удалить только своё дерево без принудительного удаления")
    const command = tool === "shell" ? String(input.command ?? "").trim() : undefined
    if (command !== undefined) scopedPath(root, input.workdir ?? root)
    if (fileReads.has(tool)) scopedPath(root, input.path ?? input.filePath ?? root)

    let consumed: ReturnType<typeof userFileInstruction>
    if (fileWrites.has(tool)) {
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
    const routine = command !== undefined && !isNight &&
      shellParts(command)?.length === 1 && isRoutineShell(command, true)
    const fallback = routine || localTools.has(tool) || tool === "opencode_worktree_remove" ? "allow" : "ask"
    const resources = command === undefined ? [resource] : shellParts(command) ?? [resource]
    const effect = await resolveEffect(tool, resources, fallback, command)
    if (effect === "deny") deny(`запрещено проектным правилом для ${tool}`)
    const prompt = nativeKey(sessionID, event, tool, input)
    const alreadyPrompted = nativePrompts.get(prompt) ?? 0
    if (alreadyPrompted === 1) nativePrompts.delete(prompt)
    else if (alreadyPrompted > 1) nativePrompts.set(prompt, alreadyPrompted - 1)
    if (effect === "ask" && !alreadyPrompted) {
      if (isNight) {
        defer(tool, [resource], sessionID, event.agent)
        deny(`действие ${tool} отложено до утра`)
      }
      await ctx.permission.assert({
        sessionID, agent: event.agent, source: { type: "tool", id: event.id, messageID: event.messageID },
        action: approval, resources: [resource], save: [],
      })
    }
    if (consumed) {
      if (instructions.get(sessionID) !== consumed) deny("указание пользователя уже использовано")
      instructions.delete(sessionID)
    }
    if (event.id && event.messageID) admitted.set(toolKey(sessionID, event, tool), effect === "ask")
  })

  await ctx.tool.hook("execute.after", (event: any) => { admitted.delete(toolKey(event.sessionID, event, event.tool)) })
  await ctx.permission.hook("evaluate", async (event: any) => {
    if (event.effect === "deny") return
    if (event.action === approval) {
      event.effect = "ask"
      return
    }
    const isNight = await night(event.sessionID)
    const resources = event.resources ?? []
    const restricted = profile?.(event.action, resources)
    if (restricted?.effect === "deny") {
      event.effect = "deny"
      event.message = restricted.source
      return
    }
    if (!event.source?.id) {
      const integration = await connection?.(event.action, resources)
      const decision = integration?.effect === "deny" ? integration : restricted ?? integration
      if (decision && decision.effect !== "allow") {
        event.effect = decision.effect
        event.message = decision.source
      }
      if (isNight && event.effect === "ask") {
        defer(event.action, resources, event.sessionID, event.agent)
        event.effect = "deny"
      }
      return
    }
    const admittedFor = (tool: string) => {
      const checked = admitted.get(toolKey(event.sessionID, event.source, tool))
      return restricted?.effect === "ask" ? checked === true : checked !== undefined
    }
    if (admittedFor(event.action) || (event.action === "edit" && [...fileWrites].some(admittedFor))) {
      event.effect = "allow"
      return
    }
    // Code Mode can check an MCP permission before the nested tool hook.
    // An ask at this point must not produce a second prompt in execute.before.
    if (event.metadata?.input && !localTools.has(event.action) && event.action !== "shell") {
      event.effect = await resolveEffect(event.action, resources, "ask")
      if (event.effect === "ask" && !isNight) {
        const prompt = nativeKey(event.sessionID, event.source, event.action, event.metadata.input)
        if (nativePrompts.size >= 512) nativePrompts.delete(nativePrompts.keys().next().value!)
        nativePrompts.set(prompt, (nativePrompts.get(prompt) ?? 0) + 1)
      } else if (event.effect === "deny") {
        event.message = `MUAGBA: запрещено проектным правилом для ${event.action}`
      }
    } else if (restricted?.effect === "ask") {
      event.effect = "ask"
      event.message = restricted.source
    }
    if (event.effect === "ask" && isNight) {
      defer(event.action, resources, event.sessionID, event.agent)
      event.effect = "deny"
      event.message = `MUAGBA: действие ${event.action} отложено до утра`
    }
  })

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
    Object.assign(event.env, sandboxEnvironment(event.cwd, event.shell))
    event.shell = launcher
  })
  return (script: string, options: RunOptions) => runScript(launcher, {
    ...options, args: [script, ...(options.args ?? [])],
    env: { ...options.env, ...sandboxEnvironment(options.cwd, "/bin/bash") },
  })
}
