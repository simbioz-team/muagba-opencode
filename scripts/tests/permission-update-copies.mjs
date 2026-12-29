// Opt-in: node scripts/tests/permission-update-copies.mjs PROJECT ...
import assert from "node:assert/strict"
import fs from "node:fs"
import {tmpdir} from "node:os"
import {basename,join,resolve} from "node:path"
import {permissionSupply,updatePlan} from "../../src/permissions/update.ts"
import {available,selectPermissionChanges} from "../../src/permissions/update-rows.ts"
import {readPermissionRules} from "../../src/permissions-config.ts"
import {loadLayers} from "../../src/permissions/layers.ts"

const repo=resolve(import.meta.dirname,"../..")
const projects=process.argv.slice(2)
assert.ok(projects.length,"Provide project paths")
for (const source of projects) {
  const tmp=fs.mkdtempSync(join(tmpdir(),"permission-copy-"))
  process.env.XDG_STATE_HOME=join(tmp,"state")
  try {
    for (const decision of ["apply","reject","apply_except","reject_except"]) {
      const root=join(tmp,decision)
      fs.mkdirSync(root)
      for (const path of ["opencode.jsonc",".muagba/config.yaml",".muagba/defaults",".muagba/permissions",
        ".muagba/manifest.json",".muagba/local/permissions.yaml",".opencode/permissions.json"]) {
        if (fs.existsSync(join(source,path))) fs.cpSync(join(source,path),join(root,path),{recursive:true,
          filter:file=>!fs.lstatSync(file).isSymbolicLink()})
      }
      const read=file=>fs.readFileSync(join(root,file),"utf8")
      const supply=permissionSupply(repo,[])
      const original=read("opencode.jsonc")
      const first=updatePlan(root,supply)
      assert.ok(!first.display().some(r=>r.blocked),"blocked source")
      assert.ok(read("opencode.jsonc")===original)
      first.commit(false,new Set(first.display().filter(available)))
      const installed=read("opencode.jsonc")
      assert.equal(updatePlan(root,supply).pending,false,"first installation repeated")
      fs.mkdirSync(join(root,".muagba/permissions"),{recursive:true})
      const file=".muagba/permissions/base.yaml"
      const custom='version: 1\nask: [{shell: "fixture *"}]\ndeny: [{shell: "fixture logs *"}, {shell: "fixture logs *"}]\n'
      fs.writeFileSync(join(root,file),custom)
      supply.remove=[{shell:"fixture logs *"}]
      supply.template=supply.template.replace('"pwd *"', '"fixture new"')
      supply.layers.set("base",'version: 1\nallow: [{shell: "fixture read"}]\n')
      const p=updatePlan(root,supply)
      const rows=p.display().filter(available)
      assert.equal(rows.filter(r=>r.after==="—").length,2)
      assert.ok(rows.some(r=>r.label.endsWith("fixture new")))
      const indices=rows.flatMap((r,i)=>r.after==="—"?[i+1]:[])
      const numbers=decision.endsWith("_except")?indices.join("-"):undefined
      const chosen=selectPermissionChanges(decision,numbers,rows)
      fs.appendFileSync(join(root,file),"# concurrent edit\n")
      assert.throws(()=>p.commit(false,chosen),/изменён/)
      fs.writeFileSync(join(root,file),custom)
      p.commit(false,chosen)
      const removed=["apply","reject_except"].includes(decision)
      assert.equal(loadLayers(root,"day").decide("shell","fixture logs a").effect,removed?"ask":"deny")
      const rules=readPermissionRules(read("opencode.jsonc"))
      assert.ok(rules.some(r=>r.resource==="pwd *"))
      assert.equal(rules.some(r=>r.resource==="fixture new"),["apply","apply_except"].includes(decision))
      assert.equal(updatePlan(root,supply).pending,false,"repeated offer")
      if (chosen.size) updatePlan(root,supply,true).apply()
      assert.ok(read("opencode.jsonc")===installed && read(file)===custom,"rollback mismatch")
      console.log("PASS",basename(source),decision)
    }
  } finally { fs.rmSync(tmp,{recursive:true,force:true}) }
}
