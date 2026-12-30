import type { Plugin } from "@opencode/plugin"
import { createAudit, type AuditFilters } from "./audit.ts"
import { policyForLaunch, resolveOperation } from "./decision.ts"
import { createMonitor } from "./monitor.ts"
import { savedByService } from "./live-saved.ts"
import { connectionGuard, type ResolveConnection } from "./connection-hooks.ts"
import type { Binding, Usage } from "../usage.ts"
import type { usageService } from "../usage/service.ts"
import type { RuntimePaths } from "../shared/runtime-paths.ts"

export async function permissionService(ctx: Pick<Plugin.Context, "command" | "session" | "location">, options: {
  root: string
  main: string
  paths?: RuntimePaths
  night: (sessionID: string) => boolean | Promise<boolean>
  connection?: ResolveConnection
  session: (id: string) => {agent?: string; parentID?: string} | undefined
  binding: (id: string) => Binding | undefined
  usage: () => ReturnType<typeof usageService> | undefined
  defer: (action: string, resources: string[], session: string, role?: string) => void
}) {
  const mode = process.env.MUAGBA_MODE === "night" ? "night" : "day"
  const policy = policyForLaunch(options.main, mode)
  const audit = createAudit(options.main, options.paths)
  const monitor = createMonitor({
    ...policy, ...options, mode, write: audit.write,
    saved:(action, resources) => savedByService(ctx.location.project?.id, action, resources),
    metadata(id) {
      const meta = options.session(id)
      const binding = options.binding(id)
      return {parent:meta?.parentID, role:meta?.agent ?? binding?.role,
        task:binding?.task ?? options.usage()?.tracker.lookup(id,meta?.parentID), model:binding?.requested}
    },
  })
  await ctx.command.transform(editor => {
    editor.add({
      name:"muagba-base/permission-report",
      description:"Журнал разрешений. Фильтры: session=… task=T-… role=… mode=night from=YYYY-MM-DD to=YYYY-MM-DD",
      execute: async ({sessionID, prompt}) => {
        const filters: AuditFilters = {}
        for (const token of prompt.text.trim().split(/\s+/).filter(Boolean)) {
          const pair = /^(session|task|role|mode|tool|stage|operation|from|to)=([\w.:-]+)$/.exec(token)
          if (!pair) throw new Error("Недопустимый фильтр отчёта разрешений")
          const [, name, value] = pair
          if (name === "from" || name === "to") {
            const time = Date.parse(value)
            if (!Number.isFinite(time)) throw new Error("Недопустимая дата")
            filters[name] = time
          } else Object.assign(filters, {[name]:value})
        }
        const usage = options.usage()
        let ledger: Usage[] | undefined
        if (usage) {
          try {
            const result = await usage.tool.execute({format:"detail", sessionID:filters.session})
            const {calls} = JSON.parse(result.content)
            ledger = calls.map((row: Usage & {nartaTask?:string}) => ({...row, task:row.task ?? row.nartaTask}))
          } catch { /* The legacy journal may still be available. */ }
        }
        const report = audit.report(filters, ledger)
        if (!ledger) report.warnings.push("Доступна только история расходов управляемых запусков.")
        const text = JSON.stringify(report, null, 2)
        await ctx.session.synthetic({sessionID, text, description:"Аудит разрешений MUAGBA", resume:false})
      },
    })
    editor.add({
      name:"muagba-base/permission-explain",
      description:"Правила MUAGBA до проверки среды: роль действие ресурс",
      execute: async ({sessionID, prompt}) => {
        const [role, action, ...args] = prompt.text.trim().split(/\s+/)
        if (!role || !action) throw new Error("Укажите роль и действие")
        const decision = policy.layers && await resolveOperation(policy.layers, action,
          [args.join(" ") || "*"], role, options.connection, !await options.night(sessionID),options.root)
        const text = policy.invalid ? "Ошибка конфигурации разрешений" : !decision ?
          "Старая политика: многослойная база не включена" : JSON.stringify({mode, ...decision}, null, 2)
        await ctx.session.synthetic({sessionID, text, description:"Правила MUAGBA до проверки среды", resume:false})
      },
    })
  })
  const guard = policy.layers && options.connection ? connectionGuard(options.connection) : options.connection
  return {monitor, ...policy, guard}
}
