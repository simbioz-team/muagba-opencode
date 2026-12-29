// One-time, owner-operated migration. Never run on plugin startup.
import {execFileSync} from "node:child_process"
import {pathToFileURL} from "node:url"

export function nativeGrant(row) {
  if (row.action !== "muagba_unlisted") return
  const shell = /^shell:([a-zA-Z0-9_][a-zA-Z0-9_.+-]*) \*$/.exec(row.resource)
  if (shell) return {action:"shell",resource:`${shell[1]} *`}
  const tool = /^tool:([a-zA-Z0-9_][a-zA-Z0-9_.+-]*)$/.exec(row.resource)?.[1]
  // Only '*' tool calls can migrate. Never change a tool consent into
  // permission to read every file, run any shell or confirm a guard.
  if (tool && !/^(?:muagba_(?:project_operation|bash_operation|unlisted)$|opencode_|read$|edit$|write$|patch$|glob$|grep$|shell$|skill$|subagent$|external_directory$|webfetch$|websearch$|generate_|execute$)/.test(tool))
    return {action:tool,resource:"*"}
}

export function migrate(projectID, id, api) {
  if (!projectID || !/^[a-zA-Z0-9_-]+$/.test(projectID) || projectID==="global") throw Error("Укажите ID проекта Git")
  const list=()=>api("get",`/api/permission/saved?projectID=${projectID}`)
    .filter(row=>row.projectID===projectID)
  const rows=list()
  const pending=rows.filter(row=>row.action==="muagba_unlisted")
  if (!id) return pending.map(row=>({id:row.id,proposed:nativeGrant(row) ?? "требуется новое согласие"}))
  const row=pending.find(r=>r.id===id)
  const grant=row && nativeGrant(row)
  if (!grant || !/^psv_[a-zA-Z0-9]+$/.test(id)) throw Error("Нет переносимого решения")
  const matches=r=>r.action===grant.action && r.resource===grant.resource
  if (rows.some(matches)) throw Error("Разрешение уже существует")
  api("patch",`/api/permission/saved/${id}`,grant)
  if (!list().some(r=>r.id===id && matches(r))) throw Error("Проверьте результат в OpenCode")
  return grant
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [project,flag,id,...rest]=process.argv.slice(2)
  if (!project || (flag!==undefined && (flag!=="--apply" || !id || rest.length)))
    throw Error("node scripts/migrate-unlisted.mjs PROJECT_ID [--apply psv_ID]")
  console.log(JSON.stringify(migrate(project,id,(method,path,body)=>{
    const args=["api",method,path,...body?["--data",JSON.stringify(body)]:[]]
    return JSON.parse(execFileSync("opencode",args,{encoding:"utf8"})).data
  }),null,2))
}
