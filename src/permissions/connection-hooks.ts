import type { Plugin } from "@opencode/plugin"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readIntegrationPermissionLayers } from "../permissions-config.ts"
import { inheritWorktreeMcp } from "./worktree-mcp.ts"
import type { Rule } from "../permissions.ts"
import { connectionPermissions, matchingRule, unverifiedMcp, type ConnectionDecision, type McpDefinition } from "./connection-rules.ts"

export type ResolveConnection = (action: string, resources: readonly string[]) =>
  Promise<ConnectionDecision | undefined>

// The monitor has already applied ordinary file matches in order. The
// downstream hooks still need live identity, native and mandatory checks.
export function connectionGuard(connection: ResolveConnection): ResolveConnection {
  return async (action, resources) => {
    let question: ConnectionDecision | undefined
    let grant: ConnectionDecision | undefined
    let covered = true
    for (const resource of resources.length ? resources : ["*"]) {
      const result = await connection(action, [resource])
      const guard = !result?.layer ? result
        : result.boundary ? {...result.boundary, identity:result.identity, authoritative:true}
        : result.effect === "allow" ? result : undefined
      if (guard?.effect === "deny") return guard
      if (guard?.effect === "ask" && (!question || guard.authoritative)) question = guard
      if (guard?.effect === "allow") grant = guard
      else covered = false
    }
    return question ?? (covered ? grant : undefined)
  }
}

export async function registerConnectionPermissions(ctx: Pick<Plugin.Context, "command" | "mcp" | "plugin" | "session">,
    root: string, main: string, template: readonly Rule[]) {
  let definitions = new Map<string, McpDefinition>()
  await ctx.mcp.transform(editor => {
    inheritWorktreeMcp(editor,root,main)
    definitions = new Map(editor.list())
  })

  const snapshot = async () => {
    const [plugins, mcp] = await Promise.all([ctx.plugin.list(), ctx.mcp.list()])
    return connectionPermissions(root, plugins.data, mcp.data, definitions, main)
  }
  const config = join(root, "opencode.jsonc")
  const decide: ResolveConnection = async (action, resources) => {
    try {
      const configured = existsSync(config)
      const boundary = configured && matchingRule(template, action, resources)
      if (boundary && boundary.effect === "deny") {
        const guidance = action === "read" ? "защита секретов. Используйте обезличенный образец." :
          action === "shell" ? "обязательные проверки публикации. Выполните push без отключения проверок." :
            "обязательное ограничение. Обратитесь к владельцу."
        return {effect:"deny", source:`Шаблон MUAGBA: ${guidance}`, authoritative:true}
      }
      const current = (await snapshot()).decision(action, resources)
      const native = configured ? readIntegrationPermissionLayers(readFileSync(config, "utf8")) : undefined
      const cached = native && matchingRule(native.cached, action, resources)
      if (!current && !cached) return
      // Prior generated copies are never a source of integration grants.
      // Handwritten native rules are kept except where a connection is missing,
      // ambiguous or was replaced, and where the owner chose a bound YAML rule.
      const projectRule = native && matchingRule(native.project.filter(rule =>
        rule.action !== "*" || rule.resource !== "*"), action, resources)
      if (projectRule?.effect === "ask" && current?.layer)
        return {...current, effect:current.effect === "deny" ? "deny" : "ask",
          boundary:{effect:"ask", source:config}, authoritative:true}
      if (projectRule && (projectRule.effect === "deny" ||
          (projectRule.effect === "ask" && current?.effect !== "deny") ||
          (projectRule.effect === "allow" && !current?.layer && !current?.authoritative && current?.effect !== "deny")))
        return {effect:projectRule.effect, source:config, identity:current?.identity, authoritative:projectRule.effect !== "allow",
          layer:projectRule.effect === "allow" ? "fallback" : undefined}
      if (current) return current
      if (cached)
        return {effect:unverifiedMcp, source:`${config}: устаревшая сгенерированная копия`, authoritative:true}
    } catch (error) {
      return {effect:"deny", source: `MUAGBA: ${error instanceof Error ? error.message : String(error)}`, authoritative:true}
    }
  }
  await ctx.command.transform(editor => editor.add({
    name: "muagba-base/connection-permissions",
    description: "Показать источники правил MCP и плагинов; с аргументом — решение для action [resource]",
    execute: async ({sessionID, prompt}) => {
      const [action, ...parts] = prompt.text.trim().split(/\s+/)
      const text = action
        ? JSON.stringify(await decide(action, parts.length ? [parts.join(" ")] : ["*"]) ?? null, null, 2)
        : JSON.stringify((await snapshot()).connections.map(connection => ({
          ...connection,
          proposal: "version: 1\n# rules: [{action: \"...\", resource: \"*\", effect: ask}]\n",
        })), null, 2)
      await ctx.session.synthetic({sessionID, text, description:"Правила подключений MUAGBA", resume:false})
    },
  }))
  return Object.assign(decide, { inventory: async () => (await snapshot()).connections })
}
