import { createHash } from "node:crypto"
import type { Rule } from "../permissions.ts"
import { permissionMatches } from "../policy.ts"

export type History = Record<string,"Принято" | "Отклонено" | "Автоматически">
export type Row = {
  key:string; path:string; label:string; before:string; after:string
  conflict?:string; blocked?:string; previous?:string; reason?:string
  subject?:Rule; outcome?:string; declined?:boolean
  removalGroup?:string
}
export type PickRows = (row:Row)=>boolean
export type Part = {rows:Row[]; render:(pick:PickRows)=>string|null;
  verify?:(actual:Record<string,unknown>|null,pick:PickRows)=>void}
export class SelectionError extends Error {}
export const changed = (row:Row) => row.before !== row.after
export const available = (row:Row) => !row.blocked && changed(row)
export const safePlanLine = (line: string) => line.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,"�")

export function row(path:string,label:string,before:string,after:string,identity=label):Row {
  const key = createHash("sha256").update(JSON.stringify([path,identity])).digest("hex")
  return {key,path,label,before,after}
}

export function formatRows(rows:Row[],plan=rows) {
  const numbers=new Map(plan.map((r,i)=>[r.key,i+1]))
  return ["№ · Изменение | Было → Станет | Предыдущее решение",...rows.map((r,i)=>{
    const tag = r.blocked ? "БЛОК" : !changed(r) ? "=" : r.before === "—" ? "+" : r.after === "—" ? "−" : "~"
    const reason = r.blocked ? `недоступно: ${r.blocked}` : r.conflict ? `конфликт: ${r.conflict}` :
      r.reason ?? (r.path === "MUAGBA" ? "выбран режим автоприменения" : !changed(r) ? "" :
      r.before === "—" ? "добавлено поставкой" : r.after === "—" ? "удалено из поставки" : "новое значение поставки")
    const detail = reason ? ` · ${reason}` : ""
    const color = r.conflict || r.blocked ? "🟣" : tag==="+"?"🟢":tag==="−"?"🔴":tag==="~"?"🟡":"⚪"
    const label = tag==="−" ? `~~${r.label}~~` : r.label
    const rank = (v:string)=>["deny","ask","allow"].indexOf(v.split(" ")[0])
    const from=rank(r.before), to=rank(r.outcome ?? r.after)
    const direction=from<0 || to<0 || from===to ? "" : from<to?" · расширение прав":" · сокращение прав"
    const line = `[${tag}] ${numbers.get(r.key) ?? i+1}. ${r.path} · ${color} ${label} | ${r.before} → ${r.after}${r.outcome?` (итог: ${r.outcome})`:""}${direction} | ${r.previous ?? "—"}${detail}`
    return safePlanLine(line)
  })]
}

export function selectNumbers(input:string,rows:Row[]) {
  const chosen = new Set<Row>()
  for (const token of input.split(",")) {
    const match = /^\s*([1-9]\d*)(?:\s*[-–]\s*([1-9]\d*))?\s*$/.exec(token)
    if (!match) throw new Error("Укажите номера через запятую, например 2, 4–6.")
    const a=Number(match[1]), b=Number(match[2] ?? match[1])
    if (a>b || b>rows.length) throw new Error("Проверьте диапазон номеров.")
    for (let n=a;n<=b;n++) {
      const item = rows[n-1]
      if (!available(item)) throw new Error(`Строка ${n} недоступна или не меняется.`)
      chosen.add(item)
    }
  }
  return chosen
}

export function selectPermissionChanges(decision:string,numbers:unknown,rows:Row[]) {
  const selectable = rows.filter(available)
  if (decision === "apply_except" || decision === "reject_except") {
    if (typeof numbers !== "string" || !numbers.trim())
      throw new SelectionError("Укажите номера исключений.")
    const exceptions = selectNumbers(numbers,rows)
    if (decision === "reject_except") return exceptions
    return new Set(selectable.filter(row=>!exceptions.has(row)))
  }
  if (typeof numbers === "string" && numbers.trim())
    throw new SelectionError("Номера исключений принимаются только в вариантах «кроме».")
  if (decision === "apply") return new Set(selectable)
  if (decision === "reject") return new Set<Row>()
  return selectNumbers(decision,rows)
}

// Ordinals distinguish repeated subjects. Never combine equal subjects from
// opposite sides of the user's JSONC overrides.
export const subjectKey = ({action,resource}:Pick<Rule,"action"|"resource">)=>JSON.stringify([action,resource])

export function ruleRows(path:string,section:string,old:Rule[],next:Rule[],remove=new Set<string>()) {
  next=next.filter(rule=>!remove.has(subjectKey(rule)))
  function index(rules:Rule[]) {
    const counts = new Map<string,number>()
    return rules.map(rule=>{
      const key = subjectKey(rule)
      const count = (counts.get(key) ?? 0)+1
      counts.set(key,count)
      return {id:JSON.stringify([section,key,count]),rule}
    })
  }
  const a=index(old), b=index(next)
  const prior=new Map(a.map(({id},i)=>[id,i]))
  const target=new Map(b.map(({id},i)=>[id,i]))
  const order = b.flatMap(({id})=>prior.has(id) ? [prior.get(id)!] : [])
  const preserved=a.some(({id,rule})=>!target.has(id) && !remove.has(subjectKey(rule)))
  const moved = !preserved && order.some((v,i)=>i>0 && v<order[i-1])
  const entries = [...b,...a.filter(({id})=>!target.has(id))].map(({id,rule})=>{
    const from = prior.get(id), to = target.get(id)
    const label = `${section} ${rule.action} ${rule.resource}`.trimStart()
    const position = moved && from!==undefined && to!==undefined && from!==to
    const item = row(path,label,from===undefined?"—":old[from].effect+(position?` (#${from+1})`:""),
      to===undefined?"—":next[to].effect+(position?` (#${to+1})`:""),id)
    item.subject=rule
    if (to===undefined && !remove.has(subjectKey(rule))) item.after=item.before
    if (to===undefined && changed(item)) {
      item.reason="явное удаление (remove)"
      item.removalGroup=JSON.stringify([path,section,subjectKey(rule)])
    }
    return {from,to,item}
  })
  const rows = entries.map(e=>e.item)
  function merge(pick:PickRows) {
    const selected=entries.filter(e=>changed(e.item) && pick(e.item))
    if (moved && selected.length) {
      if (!rows.filter(changed).every(pick))
        throw new SelectionError("При перестановке выберите все изменения этого раздела.")
      return next.map((rule,i)=>({rule,original:changed(entries[i].item)?undefined:entries[i].from}))
    }
    // Replace in place: a rejected deletion may be a more specific veto
    // following the changed rule. Never move a replacement past that veto.
    const out=old.map((rule,i)=>({rule,original:i as number|undefined}))
    const replacements=new Map(selected.filter(e=>e.from!==undefined).map(e=>[e.from!,e]))
    let cursor=0
    for (const {item,from,to} of entries) {
      if (to===undefined) continue
      if (from!==undefined) {
        cursor=out.findIndex(x=>x.original===from)+1
        if (replacements.has(from)) out[cursor-1]={rule:next[to],original:undefined}
      } else if (pick(item)) out.splice(cursor++,0,{rule:next[to],original:undefined})
    }
    return out.filter(x=>x.original===undefined || !replacements.has(x.original))
  }
  return {rows,merge,preserved,byOriginal:(index:number)=>entries.find(e=>e.from===index)!.item}
}

export function previewRemovals(rows:Row[],rules:Rule[],fallback:string) {
  for (const item of rows) {
    if (!item.subject || item.after!=="—") continue
    const {action,resource}=item.subject
    item.outcome=rules.findLast(r=>permissionMatches(r.action,action) && permissionMatches(r.resource,resource,true))?.effect ?? fallback
  }
}
