// Opt-in replay. Read only tool names and shell inputs for the selected projects.
// Never print raw input, paths, identifiers or results.
import {DatabaseSync} from "node:sqlite"
import {existsSync, readFileSync, readdirSync} from "node:fs"
import {join, resolve} from "node:path"
import {readPermissionRules} from "../../src/permissions-config.ts"
import {permissionMatches, shellParts, shellRule} from "../../src/policy.ts"
import {parse} from "yaml"

const [file,...projects]=process.argv.slice(2)
if (!projects.length) throw Error("Provide opencode.db and project paths")
const db=new DatabaseSync(file,{readOnly:true})
const rules=readPermissionRules(readFileSync(new URL("../../template/opencode.jsonc",import.meta.url),"utf8"))
const query=db.prepare(`SELECT s.version, json_extract(p.data,'$.name') AS tool,
  CASE WHEN json_extract(p.data,'$.name')='shell' THEN json_extract(p.data,'$.state.input.command') END AS command
  FROM session_part p JOIN session_v2 s ON p.session_id=s.id
  WHERE p.type='tool' AND (s.directory=? OR instr(s.directory,? || '/')=1)`)
const count=(o,key)=>o[key]=(o[key]??0)+1
const hits=new Set()
const yamlRules=["base","roles/build"].flatMap(key=>
  parse(readFileSync(new URL(`../../src/permissions/defaults/${key}.yaml`,import.meta.url),"utf8")).allow)
const yamlHits=new Set()
const known=new Set("git gh npm npx python python3 node bash sh docker sed cat rg grep find ls head tail uv make pytest curl jq sort".split(" "))
for (const project of projects.map(p=>resolve(p))) {
  const versions={}, other={}, journal={}, questions=new Set(), answers=new Map()
  function replay(command,counters) {
    const stages=typeof command==="string" && shellParts(command)
    if (!stages?.length) return count(counters,"unparsed")
    for (const stage of stages) {
      for (const rule of yamlRules)
        if (rule.shell && permissionMatches(rule.shell,stage,true)) yamlHits.add(rule)
      const rule=shellRule(stage,rules)
      if (rule?.action==="shell") {
        count(counters,rule.effect)
        hits.add(rule)
      } else {
        count(counters,"noSpecificMatch")
        const name=stage.split(/\s/)[0]
        count(other,known.has(name)?name:"other")
      }
    }
  }
  for (const {version,tool,command} of query.iterate(project,project)) {
    const totals=versions[version]??={}
    count(totals,"calls")
    for (const rule of yamlRules) if (tool!=="shell" && Object.hasOwn(rule,["write","patch"].includes(tool)?"edit":tool))
      yamlHits.add(rule)
    if (tool==="shell") {
      count(totals,"shell")
      replay(command,totals)
    }
  }
  for (const path of [".opencode/logs",".muagba/runtime/logs",".claude/logs"]) {
    const dir=join(project,path)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir,{recursive:true})) {
      if (!entry.endsWith(".jsonl")) continue
      count(journal,"files")
      for (const line of readFileSync(join(dir,entry),"utf8").split("\n").filter(Boolean)) {
        let row
        try {row=JSON.parse(line)} catch {count(journal,"invalid");continue}
        count(journal,"lines")
        if (entry.startsWith("permission-audit/")) {
          if (row.kind==="question") questions.add(row.request)
          if (row.kind==="answer") answers.set(row.request,row.answer)
        }
        if (row.event==="permission" && row.action==="shell" && Array.isArray(row.resources))
          for (const cmd of row.resources) replay(cmd,journal)
      }
    }
  }
  for (const id of questions) count(journal,answers.get(id)??"missing")
  console.log({versions,other,journal,questions:questions.size})
}
console.log("Distinct final shell rules observed:",hits.size)
console.log("YAML patterns observed (ignoring role):",yamlHits.size,"of",yamlRules.length)
console.log("No historical match:",yamlRules.filter(rule=>!yamlHits.has(rule)))
db.close()
