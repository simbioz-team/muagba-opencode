import type { Plugin } from "@opencode/plugin"
import { askForm } from "../routing-admin.ts"
import { permissionSupply, updatePlan, type Inventory } from "./update.ts"
import { recoverChanges } from "./update-store.ts"
import { available, formatRows, selectPermissionChanges, SelectionError } from "./update-rows.ts"

const command = "muagba-base/permissions-update"
const description = "Обновление разрешений MUAGBA"
const formNotice = {muagbaPermissionUpdate:true}
type Plan = ReturnType<typeof updatePlan>
type Options = {
  root:string; main:string; pluginRoot:string
  inventory?:()=>Promise<Inventory>
  night:(id:string)=>boolean|Promise<boolean>
  log:(event:string,meta:Record<string,unknown>)=>void
  signal:AbortSignal
}

function summary(p:Plan) {
  return [
    `${p.from ?? "Без истории"} → ${p.to ?? "исходное состояние"}. Изменений файлов: ${p.count}.`,
    p.conflicts.length ? `Конфликты: ${p.conflicts.join(", ")}` :
    p.paused ? "Автоматическое применение приостановлено." :
      !p.pending ? "Разрешения актуальны." : p.compatible ? "Совместимые изменения." : "Требуется согласование владельца.",
    `Автоприменение совместимых изменений: ${p.auto ? "включено" : "выключено"}.`,
  ].join("\n")
}

export async function registerPermissionUpdate(ctx:Pick<Plugin.Context,"command"|"session">, options:Options) {
  const {root,main,pluginRoot,inventory,night,signal,log} = options
  let busy = false
  let offered: string | undefined
  const plan = async (rollback=false) => {
    if (!inventory) throw new Error("Нет сведений о подключениях")
    const connections = await inventory()
    return updatePlan(main,permissionSupply(pluginRoot,connections),rollback)
  }
  const record = (source:string,result:string,p?:Plan) => log("permissions_update",{
    source,result,from:p?.from,to:p?.to,files:p?.count,conflicts:p?.conflicts.length,
  })
  const send = async (sessionID:string,text:string) => {
    await ctx.session.synthetic({sessionID,text,description,resume:false})
  }
  const failure = `Обновление остановлено. Проверьте конфигурацию, права файлов и доступность подключений. /${command} check`
  async function run(sessionID:string,action:string,automatic=false) {
    if (!automatic && root !== main && !["check","diff"].includes(action)) return send(sessionID,`Запустите /${command} в основном дереве проекта.`)
    if (busy || signal.aborted) {
      if (!automatic && !signal.aborted) return send(sessionID,"Обновление разрешений уже выполняется.")
      return
    }
    if (!["","check","diff","rollback","enable","disable"].includes(action))
      return send(sessionID,`/${command} [check | diff | rollback | enable | disable]`)
    const source = automatic ? "auto" : action || "manual"
    const inspect = action === "check" || action === "diff"
    busy = true
    try {
      const rollback = action === "rollback"
      const p = await plan(rollback)
      const text = summary(p)
      if (inspect) return await send(sessionID,[main,text,...formatRows(p.display())].join("\n"))
      if (automatic && (!p.active || !p.pending || p.paused || p.id === offered)) return
      const enable = action === "enable" || (action !== "disable" && p.auto)
      const rows = p.display(enable)
      const fullPlan = [root,text,...(rollback?p.diff:formatRows(rows))].join("\n")
      const session = await ctx.session.get({sessionID})
      if (session.parentID || session.location?.directory !== root || await night(sessionID) || signal.aborted) {
        record(source,"deferred",p)
        if (!automatic && !signal.aborted)
          return await send(sessionID,"Подтвердите обновление днём в основной сессии проекта.")
        return
      }
      if (automatic) {
        offered = p.id
        if (root !== main) return await send(sessionID,`${fullPlan}\nПодтвердить можно в основном дереве.`)
        if (p.auto && !p.conflicts.length && p.compatible) {
          if ((await plan()).id !== p.id || signal.aborted)
            return await send(sessionID,"Условия обновления изменились. Проверьте новый план.")
          const result = p.apply(true,true)
          record(source,"applied",p)
          return await send(sessionID,[fullPlan,`Обновлено автоматически. Файлов: ${result.count}.`,
            ...result.report,result.count?"Выполните /reload.":""].join("\n"))
        }
      }
      if (!p.active || (rollback ? p.conflicts.length : !rows.some(available))) {
        record(source,p.conflicts.length ? "conflict" : "current",p)
        return await send(sessionID,fullPlan)
      }
      const title = rollback ? "Откатить обновление разрешений?" :
        enable !== p.auto ? `${enable ? "Включить" : "Отключить"} автоприменение и обновить разрешения?` :
          "Обновить разрешения проекта?"
      const approval = AbortSignal.any([signal,AbortSignal.timeout(600_000)])
      const answer = await askForm(ctx,sessionID,title,[{
        type:"string",key:"decision",title:"Решение владельца",required:true,custom:false,
        description:[root,text,"План в чате и по F4. Отмена через 10 минут."].join("\n"),default:"cancel",
        options:[{value:"cancel",label:"Отмена без записи"},
          {value:"apply",label:rollback?"Подтверждаю откат":"Принять всё"},
          ...rollback?[]:[
            {value:"apply_except",label:"Принять всё, кроме указанных номеров"},
            {value:"reject",label:"Отклонить всё"},
            {value:"reject_except",label:"Отклонить всё, кроме указанных номеров"},
          ]],
      },...rollback?[]:[{
        type:"string",key:"numbers",title:"Номера исключений",
        description:"Только для вариантов «кроме»: например 2, 3, 6–7. Строки БЛОК недоступны.",
        required:false,
      }]],approval,async ()=>{
        await ctx.session.synthetic({sessionID,text:fullPlan,
          description:"MUAGBA: план обновления разрешений",metadata:formNotice,resume:false})
      },{muagbaPermissionPlan:fullPlan}).catch(()=>null)
      const decision = answer?.decision
      if (typeof decision!=="string" || decision==="cancel" || (rollback && decision!=="apply") || approval.aborted) {
        record(source,"cancelled",p)
        if (!signal.aborted) await ctx.session.synthetic({sessionID,metadata:formNotice,resume:false,
          description:"MUAGBA: обновление отменено",text:"Обновление не применено. Повторите команду для нового подтверждения."})
        return
      }
      let selected
      try {
        selected = selectPermissionChanges(decision,answer?.numbers,rows)
      } catch (error) {
        return await send(sessionID,`${error} Без записи. Повторите команду.`)
      }
      const current = await ctx.session.get({sessionID})
      if (current.parentID || current.location?.directory !== root || await night(sessionID) ||
          (await plan(rollback)).id !== p.id || approval.aborted) {
        record(source,"stale",p)
        return await send(sessionID,"Изменились условия обновления. Повторите проверку.")
      }
      const result = rollback ? p.apply() : p.commit(enable,selected)
      record(source,!rollback && !selected.size?"rejected":"applied",{...p,count:result.count})
      const skipped = rows.filter(r=>r.blocked || (available(r) && !selected.has(r)))
      const status = rollback ? "Откат выполнен" : !selected.size ? "Все изменения отклонены" :
        skipped.length ? "Обновление применено частично" : "Разрешения обновлены"
      await send(sessionID,[`${status}. Файлов: ${result.count}.`, ...result.report,
        ...skipped.length ? ["Не применено:",...formatRows(skipped,rows).slice(1)] : [],
        result.count?"Выполните /reload.":""].join("\n"))
    } catch (error) {
      if (error instanceof SelectionError) return await send(sessionID,`${error.message} Без записи. Повторите команду.`)
      if (!inspect) record(source,"error")
      if (!signal.aborted) await send(sessionID,failure)
    } finally { busy = false }
  }
  await ctx.command.transform(editor=>editor.add({
    name:command,description:`${description}: check, diff, rollback, enable, disable`,
    execute:({sessionID,prompt})=>prompt.text.trim()==="offer" ? notify(sessionID) : run(sessionID,prompt.text.trim()),
  }))
  function notify(sessionID:string) {
    return inventory ? run(sessionID,"",true) : Promise.resolve()
  }
  return notify
}

export function recoverPermissions(main:string) {
  recoverChanges(main)
}
