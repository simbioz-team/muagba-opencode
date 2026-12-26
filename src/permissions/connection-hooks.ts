import type { Plugin } from "@opencode/plugin"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readIntegrationPermissionLayers } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"
import { connectionPermissions, matchingRule, type McpDefinition } from "./connection-rules.ts"

export type ResolveConnection = (action: string, resources: readonly string[]) =>
  Promise<{ effect: Rule["effect"]; source: string; authoritative?: boolean } | undefined>

export async function registerConnectionPermissions(ctx: Pick<Plugin.Context, "command" | "mcp" | "plugin" | "session">,
    root: string, main: string, template: readonly Rule[]) {
  let definitions = new Map<string, McpDefinition>()
  await ctx.mcp.transform(editor => {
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
      if (boundary && boundary.effect === "deny")
        return {effect:"deny", source:"Шаблон MUAGBA: обязательный запрет", authoritative:true}
      const current = (await snapshot()).decision(action, resources)
      const native = configured ? readIntegrationPermissionLayers(readFileSync(config, "utf8")) : undefined
      const cached = native && matchingRule(native.cached, action, resources)
      if (!current && !cached) return
      // Prior generated copies are never a source of integration grants.
      // Handwritten native rules are kept except where a connection is missing,
      // ambiguous or was replaced, and where the owner chose a bound YAML rule.
      const projectRule = native && matchingRule(native.project.filter(rule =>
        rule.action !== "*" || rule.resource !== "*"), action, resources)
      if (projectRule && (projectRule.effect === "deny" ||
          (projectRule.effect === "ask" && current?.effect !== "deny") ||
          (projectRule.effect === "allow" && !current?.authoritative && current?.effect !== "deny")))
        return {effect:projectRule.effect, source:config, authoritative:projectRule.effect !== "allow"}
      if (current) return current
      if (cached)
        return {effect:"ask", source:`${config}: устаревшая сгенерированная копия`, authoritative:true}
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
          proposal: connection.identity
            ? `version: 1\nidentity: ${connection.identity}\n# rules: [{action: "...", resource: "*", effect: ask}]\n`
            : undefined,
        })), null, 2)
      await ctx.session.synthetic({sessionID, text, description:"Правила подключений MUAGBA", resume:false})
    },
  }))
  return Object.assign(decide, { inventory: async () => (await snapshot()).connections })
}
