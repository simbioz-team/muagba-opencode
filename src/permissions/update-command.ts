import type { Plugin } from "@opencode/plugin"
import { askForm } from "../routing-admin.ts"
import { permissionSupply, updatePlan, type Inventory } from "./update.ts"
import { recoverChanges } from "./update-store.ts"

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
  if (p.conflicts.length) return `Без записи. Конфликты: ${p.conflicts.join(", ")}`
  return [
    `${p.from ?? "Без истории"} → ${p.to ?? "исходное состояние"}. Изменений файлов: ${p.count}.`,
    p.paused ? "После отката автоматическое применение приостановлено." :
      !p.pending ? "Разрешения актуальны." : p.compatible ? "Совместимые изменения." : "Требуется согласование владельца.",
    `Автоприменение совместимых изменений: ${p.auto ? "включено" : "выключено"}.`,
  ].join("\n")
}

export async function registerPermissionUpdate(ctx:Pick<Plugin.Context,"command"|"session">, options:Options) {
  const {root,main,pluginRoot,inventory,night,signal,log} = options
  let busy = false
  let notice = ""
  let pending = ""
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
    if (root !== main && !["check","diff"].includes(action)) return send(sessionID,`Запустите /${command} в основном дереве проекта.`)
    if (busy) return send(sessionID,"Обновление разрешений уже выполняется.")
    if (!["","check","diff","rollback","enable","disable"].includes(action))
      return send(sessionID,`/${command} [check | diff | rollback | enable | disable]`)
    const source = automatic ? "auto" : action || "manual"
    const inspect = action === "check" || action === "diff"
    busy = true
    try {
      const rollback = action === "rollback"
      const p = await plan(rollback)
      const text = summary(p)
      if (inspect) return await send(sessionID,[main,text,...(action === "diff" ? p.diff : [])].join("\n"))
      if (automatic && (p.id !== pending || !p.auto || p.paused)) return
      pending = ""
      const enable = action === "enable" || (action !== "disable" && p.auto)
      if (p.conflicts.length || (!p.pending && p.auto === enable && !rollback)) {
        record(source,p.conflicts.length ? "conflict" : "current",p)
        return await send(sessionID,text)
      }
      const session = await ctx.session.get({sessionID})
      if (session.parentID || session.location?.directory !== root || await night(sessionID)) {
        record(source,"deferred",p)
        return await send(sessionID,"Подтвердите обновление днём в основной сессии проекта.")
      }
      const title = rollback ? "Откатить обновление разрешений?" :
        enable !== p.auto ? `${enable ? "Включить" : "Отключить"} автоприменение и обновить разрешения?` :
          "Обновить разрешения проекта?"
      const approval = AbortSignal.any([signal,AbortSignal.timeout(600_000)])
      const fullPlan = [root,text,...p.diff].join("\n")
      const answer = await askForm(ctx,sessionID,title,[{
        type:"string",key:"decision",title:"Решение владельца",required:true,custom:false,
        description:[root,text,"F4 — полный план в терминале MUAGBA. Отмена через 10 минут."].join("\n"),default:"cancel",
        options:[{value:"cancel",label:"Оставить как есть"},{value:"apply",label:"Подтверждаю весь план"}],
      }],approval,async ()=>{
        await ctx.session.synthetic({sessionID,text:fullPlan,
          description:"MUAGBA: план обновления разрешений",metadata:formNotice,resume:false})
      },{muagbaPermissionPlan:fullPlan}).catch(()=>null)
      if (answer?.decision !== "apply" || approval.aborted) {
        record(source,"cancelled",p)
        if (!signal.aborted) await ctx.session.synthetic({sessionID,metadata:formNotice,resume:false,
          description:"MUAGBA: обновление отменено",text:"Обновление не применено. Повторите команду для нового подтверждения."})
        return
      }
      const current = await ctx.session.get({sessionID})
      if (current.parentID || current.location?.directory !== root || await night(sessionID) ||
          (await plan(rollback)).id !== p.id || approval.aborted) {
        record(source,"stale",p)
        return await send(sessionID,"Изменились условия обновления. Повторите проверку.")
      }
      p.apply(enable)
      notice = ""
      record(source,"applied",p)
      await send(sessionID,`${rollback ? "Откат выполнен" : "Разрешения обновлены"}. Файлов: ${p.count}. Выполните /reload.`)
    } catch {
      if (!inspect) record(source,"error")
      if (!signal.aborted) await send(sessionID,failure)
    } finally { busy = false }
  }
  await ctx.command.transform(editor=>editor.add({
    name:command,description:`${description}: check, diff, rollback, enable, disable`,
    execute:({sessionID,prompt})=>run(sessionID,prompt.text.trim()),
  }))
  // Plugin inventory becomes available only after setup has returned.
  async function startup() {
    if (!inventory || signal.aborted) return
    try {
      const p = await plan()
      if (!p.active || !p.pending || p.paused || signal.aborted || busy) return
      if (main !== root) {
        notice = `Обновление разрешений доступно в основном дереве. /${command} diff`
      } else if (p.auto && !p.conflicts.length && p.compatible) {
        p.apply()
        record("auto","applied",p)
        notice = `Разрешения обновлены автоматически. Файлов: ${p.count}.`
      } else {
        record("auto",p.conflicts.length ? "conflict" : "pending",p)
        if (p.auto && !p.conflicts.length) pending = p.id
        notice = `${summary(p)}\n/${command} diff`
      }
    } catch { record("auto","error"); notice = failure }
  }
  const ready = startup()
  let notified = false
  return async (sessionID:string) => {
    await ready
    if (notified || !notice || signal.aborted) return
    notified = true
    if (pending && !await night(sessionID)) await run(sessionID,"",true)
    else await send(sessionID,notice)
  }
}

export function recoverPermissions(main:string) {
  recoverChanges(main)
}
