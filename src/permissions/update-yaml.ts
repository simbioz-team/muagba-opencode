import { isSeq, parseDocument } from "yaml"
import type { Rule } from "../permissions.ts"
import { changed, row, ruleRows, SelectionError, subjectKey, type PickRows } from "./update-rows.ts"

type Values = Record<string,unknown>
const groups = ["allow","ask","deny"] as const
export function entries(value:Values|null) {
  if (!value) return []
  if (Array.isArray(value.rules)) return (value.rules as Rule[]).map((rule,index)=>({rule,group:"rules",index}))
  return groups.flatMap(group=>((value[group] ?? []) as Record<string,string>[]).map((entry,index)=>{
    const {effect,...subject} = entry
    const [[action,resource]] = Object.entries(subject)
    return {rule:{action,resource,effect:(effect ?? group) as Rule["effect"]},group,index}
  }))
}

// Edit sequence values only. Unselected items use the source slices, including
// comments on block items. The caller validates the result before committing.
export function yamlRows(path:string,before:string|null,after:string|null,old:Values|null,next:Values|null,
    fallback?:[string,string],edited=false,remove=new Set<string>()) {
  const prior = entries(old)
  const desired = entries(next)
  const {rows,merge,preserved} = ruleRows(path,"",prior.map(x=>x.rule),desired.map(x=>x.rule),remove)
  const patchOnly=preserved || desired.some(x=>remove.has(subjectKey(x.rule)))
  const structural = !patchOnly && before!==after && !rows.some(changed)
  if (preserved && fallback) fallback=[fallback[0],fallback[0]]
  const binding = row(path,fallback?"Решение MCP по умолчанию":"Слой",
    fallback?.[0] ?? (old?"установлен":"—"), fallback?.[1] ?? (next?"установлен":"—"))
  if (structural && !changed(binding)) binding.after+=" (обновить файл)"
  if (structural || fallback || !rows.length) rows.push(binding)
  function render(pick:PickRows) {
    const changes = rows.filter(changed)
    if (!changes.some(pick)) return before
    const all=changes.every(pick)
    if (all && !patchOnly && (!edited || structural || !after || !before)) return after
    if (!all && fallback && changed(binding))
      throw new SelectionError("Изменение решения MCP по умолчанию требует совместного выбора строк этого подключения.")
    if (all && !patchOnly && old && (Array.isArray(old.rules)!==Array.isArray(next?.rules) ||
        groups.some(g=>old[g]!==undefined) && !groups.some(g=>next?.[g]!==undefined))) return after
    const base = next && (!old || pick(binding)) ? next : old
    const legacy = Array.isArray(base?.rules)
    const doc = parseDocument(before ?? "version: 1\n")
    const eol = before?.includes("\r\n") ? "\r\n" : "\n"
    const output = merge(pick)
    let result = before ?? `version: 1${eol}`
    const patches:{start:number;end:number;text:string}[] = []
    for (const group of [...groups,"rules"]) {
      const seq = doc.get(group)
      const list = output.filter(({rule,original})=>legacy ? group==="rules" :
        group===(original===undefined ? rule.effect : prior[original].group))
      const originalGroup=prior.flatMap((entry,i)=>entry.group===group?[i]:[])
      if (list.length===originalGroup.length && list.every((x,i)=>x.original===originalGroup[i])) continue
      const ranges=isSeq(seq)?seq.items.map(item=>(item as {range:[number,number,number]}).range):[]
      const items = list.map(({rule,original})=>{
        if (original!==undefined && isSeq(seq) && prior[original].group===group) {
          const index=prior[original].index
          const [start,end]=ranges[index]
          const gap=result.slice(index?ranges[index-1][1]:seq.range![0]+1,start)
          const comments=gap.match(/#[^\r\n]*/g) ?? []
          const indent=" ".repeat(start-result.lastIndexOf("\n",start)-1)
          return comments.map(c=>c+eol+indent).join("")+result.slice(start,end).replace(/\r?\n$/,"")
        }
        return JSON.stringify(legacy ? rule : {[rule.action]:rule.resource})
      })
      if (!isSeq(seq)) {
        if (items.length) result+=`${eol}${group}: [${items.join(", ")}]${eol}`
        continue
      }
      if (!seq.range) throw new Error("Неизвестный формат списка")
      const [start,end] = seq.range
      const indent = " ".repeat(start-result.lastIndexOf("\n",start)-1)
      const text = seq.flow || !items.length ? `[${items.join(", ")}]` :
        items.map(x=>"- "+x).join(eol+indent)
      patches.push({start,end,text:text+(result[end-1]==="\n"?eol:"")})
    }
    for (const patch of patches.sort((a,b)=>b.start-a.start))
      result=result.slice(0,patch.start)+patch.text+result.slice(patch.end)
    return result
  }
  function verify(actual:Values|null,pick:PickRows) {
    const normalize=(rules:Rule[])=>rules.map(({action,resource,effect})=>JSON.stringify([action,resource,effect]))
    const expected=merge(pick).map(x=>x.rule)
    if (!Array.isArray(actual?.rules))
      expected.sort((a,b)=>groups.indexOf(a.effect)-groups.indexOf(b.effect))
    const written=entries(actual).map(x=>x.rule)
    if (!Array.isArray(actual?.rules))
      written.sort((a,b)=>groups.indexOf(a.effect)-groups.indexOf(b.effect))
    if (JSON.stringify(normalize(expected))!==JSON.stringify(normalize(written)))
      throw new SelectionError("Невозможно сохранить порядок выбранных правил слоя.")
  }
  return {rows,render,verify}
}
