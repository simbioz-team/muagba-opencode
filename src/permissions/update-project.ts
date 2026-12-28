import { parseProjectPermissions, permissionsFile, projectEffect } from "../project-permissions.ts"
import type { Rule } from "../permissions.ts"
import { row, subjectKey, type PickRows, type Row } from "./update-rows.ts"

// Project profiles can contain unrelated grants. Keep the original groups and
// remove only the selected occurrences; never convert the policy version.
export function projectRemovals(text:string,remove:Set<string>) {
  const raw=JSON.parse(text)
  const {profiles=[],version,allow,ask,deny}=raw
  if (version!==1 && version!==2 || !Array.isArray(profiles)) throw new Error(permissionsFile)
  const policy=parseProjectPermissions({version,allow,ask,deny})
  const rows:Row[]=[]
  const edits:{profile?:number;field:string;items:Map<number,Row>}[]=[]
  function group(values:string[],field:string,effect:Rule["effect"],
      subject:(pattern:string)=>[string,string],profile?:number) {
    if (!Array.isArray(values)) throw new Error(permissionsFile)
    const items=new Map<number,Row>()
    for (const [index,pattern] of values.entries()) {
      if (typeof pattern!=="string") throw new Error(permissionsFile)
      const [action,resource]=subject(pattern)
      const rule={action,resource,effect}
      if (!remove.has(subjectKey(rule))) continue
      const label=profile===undefined ? "" : `Профиль ${profile+1} `
      const r=row(permissionsFile,`${label}${action} ${resource}`,effect,"—",
        JSON.stringify([profile,field,pattern,items.size]))
      r.conflict="удаление пользовательского правила"
      r.removalGroup=JSON.stringify([permissionsFile,profile,field,pattern])
      r.subject=rule
      rows.push(r)
      items.set(index,r)
    }
    if (items.size) edits.push({profile,field,items})
  }
  if (policy) for (const effect of ["allow","ask","deny"] as const) {
    group(policy[effect],effect,effect,pattern=>{
      const qualified=/^([\w.-]+):(.*)$/.exec(pattern)
      if (qualified) return [qualified[1],qualified[2]]
      return remove.has(JSON.stringify(["tool",pattern])) ? ["tool",pattern] : ["shell",pattern]
    })
  }
  for (const [i,p] of profiles.entries()) {
    group(p.tools ?? [],"tools","allow",name=>["tool",name],i)
    group(p.skills ?? [],"skills","allow",name=>["skill",name],i)
    for (const field of ["ownerShell","checks"]) group(p[field] ?? [],field,"allow",cmd=>["shell",cmd],i)
  }
  function render(pick:PickRows) {
    if (!rows.some(pick)) return text
    const result=structuredClone(raw)
    for (const {profile,field,items} of edits) {
      const target=profile===undefined?result:result.profiles[profile]
      target[field]=target[field].filter((_:unknown,i:number)=>!items.has(i) || !pick(items.get(i)!))
    }
    for (const r of rows.filter(pick)) {
      const {action,resource}=r.subject!
      r.outcome=policy?projectEffect(result,action==="tool"?resource:action,action==="tool"?undefined:resource):"по правилам роли"
    }
    return JSON.stringify(result,null,2)+"\n"
  }
  return {rows,render}
}
