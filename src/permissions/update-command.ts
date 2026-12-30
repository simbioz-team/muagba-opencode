import type { Plugin } from "@opencode/plugin"
import { askForm } from "../routing-admin.ts"
import { permissionSupply, resetPlan, updatePlan, type Inventory, type Supply } from "./update.ts"
import { recoverChanges } from "../configuration/update-store.ts"
import { available, formatRows, selectPermissionChanges, SelectionError } from "./update-rows.ts"

const command = "muagba-base/permissions-update"
const description = "Обновление MUAGBA"
const formNotice = {muagbaPermissionUpdate:true}
type Plan = ReturnType<typeof updatePlan>
type Options = {
  root:string; main:string; pluginRoot:string
  inventory?:()=>Promise<Inventory>
  configuration?:()=>NonNullable<Supply["configuration"]> | Promise<NonNullable<Supply["configuration"]>>
  frame?:()=>Promise<NonNullable<Supply["frame"]>>
  night:(id:string)=>boolean|Promise<boolean>
  log:(event:string,meta:Record<string,unknown>)=>void
  signal:AbortSignal
  afterUpdate?:(sessionID:string)=>Promise<void>
}

function summary(p:Plan) {
  return [
    `${p.from ?? "Без истории"} → ${p.to ?? "исходное состояние"}. Изменений файлов: ${p.count}.`,
    p.conflicts.length ? `Конфликты: ${p.conflicts.join(", ")}` :
    p.paused ? "Автоматическое применение приостановлено." :
      !p.pending ? "Управляемые файлы актуальны." : p.compatible ? "Совместимые изменения." : "Требуется согласование владельца.",
    `Автоприменение совместимых изменений: ${p.auto ? "включено" : "выключено"}.`,
  ].join("\n")
}

export async function registerPermissionUpdate(ctx:Pick<Plugin.Context,"command"|"session">, options:Options) {
  const {root,main,pluginRoot,inventory,night,signal,log} = options
  let busy = false
  let offered: string | undefined
  const plan = async (rollback=false) => {
    if (!inventory) throw new Error("Нет сведений о подключениях")
    const [connections,frame] = await Promise.all([inventory(),options.frame?.()])
    let configuration: Supply["configuration"]
    try { configuration = await options.configuration?.() }
    catch { configuration = null }
    return updatePlan(main,{...permissionSupply(pluginRoot,connections),configuration,frame},rollback)
  }
  const record = (source:string,result:string,p?:Plan) => log("permissions_update",{
    source,result,from:p?.from,to:p?.to,files:p?.count,conflicts:p?.conflicts.length,
  })
  const send = async (sessionID:string,text:string,title=description) => {
    await ctx.session.synthetic({sessionID,text,description:title,resume:false})
  }
  const failure = `Обновление остановлено. Проверьте конфигурацию, права файлов и доступность подключений. /${command} check`
  async function run(sessionID:string,action:string,automatic=false) {
    if (root !== main) {
      if (!automatic) return send(sessionID,`Для точного плана нужны подключения основного дерева. Запустите /${command} в основном дереве проекта: ${main}`)
      return
    }
    if (busy || signal.aborted) {
      if (!automatic && !signal.aborted) return send(sessionID,"Обновление уже выполняется.")
      return
    }
    if (!["","check","diff","reset","rollback","enable","disable"].includes(action))
      return send(sessionID,`/${command} [check | diff | reset | rollback | enable | disable]`)
    const source = automatic ? "auto" : action || "manual"
    const inspect = action === "check" || action === "diff"
    busy = true
    try {
      if (action==="reset") {
        const eligible=async ()=>{
          const current=await ctx.session.get({sessionID})
          return !current.parentID && current.location?.directory===root && !await night(sessionID) && !signal.aborted
        }
        if (!await eligible()) return send(sessionID,"Восстановление доступно днём в основной сессии проекта.")
        const reset=()=>resetPlan(main,permissionSupply(pluginRoot,[]))
        const p=reset()
        if (!p.report.length) return send(sessionID,"Базовые файлы разрешений актуальны.")
        const approval=AbortSignal.any([signal,AbortSignal.timeout(600_000)])
        const text=[main,"Заменить все правила OpenCode (* * → ask), включая запреты агентов, очистить профили и локальные слои. Подключения и «Всегда» сохраняются. Предыдущий откат будет заменён.",...p.report].join("\n")
        const answer=await askForm(ctx,sessionID,"Восстановить базовые разрешения MUAGBA?",[
          {type:"string",key:"decision",title:"Решение владельца",description:"Заменить правила и запреты агентов. План в чате и по F4.",required:true,custom:false,
            default:"cancel",options:[{value:"cancel",label:"Отмена"},{value:"apply",label:"Заменить разрешения"}]},
        ],approval,async ()=>{await ctx.session.synthetic({sessionID,text,description:"MUAGBA: план восстановления",metadata:formNotice,resume:false})},
        {muagbaPermissionPlan:text}).catch(()=>null)
        if (answer?.decision!=="apply" || !await eligible() || approval.aborted || reset().id!==p.id)
          return send(sessionID,"Восстановление отменено или условия изменились.")
        p.apply()
        record(source,"applied")
        return send(sessionID,["Базовые разрешения восстановлены в основном дереве. Выполните /reload.",...p.report].join("\n"))
      }
      const rollback = action === "rollback"
      let p = await plan(rollback)
      if (inspect) return await send(sessionID,[main,summary(p),...formatRows(p.display().filter(r=>action==="diff" || available(r) && !r.declined || r.blocked)),
        ...(action === "diff" ? p.details() : [])].join("\n"))
      if (automatic && (!p.active || !p.pending || p.paused || p.id === offered)) return
      const session = await ctx.session.get({sessionID})
      if (session.parentID || session.location?.directory !== root || await night(sessionID) || signal.aborted) {
        record(source,"deferred",p)
        if (!automatic && !signal.aborted)
          return await send(sessionID,"Подтвердите обновление днём в основной сессии проекта.")
        return
      }
      if (automatic) {
        if (p.automaticRows.length) {
          if ((await plan()).id !== p.id || await night(sessionID) || signal.aborted)
            return await send(sessionID,"Условия обновления изменились. Проверьте новый план.")
          const result = p.commit(p.auto,new Set(p.automaticRows),true)
          if(result.count) await options.afterUpdate?.(sessionID).catch(()=>record(source,"notification_failed"))
          record(source,"applied",p)
          await send(sessionID,[`Обновлено автоматически. Файлов: ${result.count}.`,
             ...result.report,result.count?"Выполните /reload.":""].join("\n"))
          p = await plan()
          if (!p.pending || p.paused || signal.aborted) return
        }
        offered = p.id
      }
      const text = summary(p)
      const enable = action === "enable" || (action !== "disable" && p.auto)
      const rows = p.display(enable).filter(r=>r.blocked || available(r) && !r.declined)
      const fullPlan = [root,text,...(rollback?p.diff:[...formatRows(rows),...p.details(rows)])].join("\n")
      if (!p.active || (rollback ? p.conflicts.length : !rows.some(available))) {
        record(source,p.conflicts.length ? "conflict" : "current",p)
        return await send(sessionID,fullPlan)
      }
      const title = rollback ? "Откатить обновление MUAGBA?" :
        enable !== p.auto ? `${enable ? "Включить" : "Отключить"} автоприменение и обновить MUAGBA?` :
          "Обновить управляемые файлы проекта?"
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
           description:"MUAGBA: план обновления",metadata:formNotice,resume:false})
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
      if(result.count) await options.afterUpdate?.(sessionID).catch(()=>record(source,"notification_failed"))
      record(source,!rollback && !selected.size?"rejected":"applied",{...p,count:result.count})
      const skipped = rows.filter(r=>r.blocked || (available(r) && !selected.has(r)))
      const status = rollback ? "Откат выполнен" : !selected.size ? "Все изменения отклонены" :
         skipped.length ? "Обновление применено частично" : "MUAGBA обновлена"
      await send(sessionID,[`${status}. Файлов: ${result.count}.`, ...result.report,
        ...skipped.length ? ["Не применено:",...formatRows(skipped,rows).slice(1)] : [],
        result.count?"Выполните /reload.":""].join("\n"),status)
    } catch (error) {
      if (error instanceof SelectionError) return await send(sessionID,`${error.message} Без записи. Повторите команду.`)
      if (!inspect) record(source,"error")
      if (!signal.aborted) await send(sessionID,failure)
    } finally { busy = false }
  }
  await ctx.command.transform(editor=>editor.add({
    name:command,description:`${description}: check, diff, reset, rollback, enable, disable`,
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
