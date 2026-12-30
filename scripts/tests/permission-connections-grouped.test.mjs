import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { connectionPermissions } from "../../src/permissions/connection-rules.ts"
import { connectionGuard, registerConnectionPermissions } from "../../src/permissions/connection-hooks.ts"
import { loadLayers } from "../../src/permissions/layers.ts"
import { resolveOperation } from "../../src/permissions/decision.ts"

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "muagba-groups-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const definitions = new Map(["docs", "narta", "narta-agent"].map(name => [name, {type:"local", command:[name]}]))
  const servers = [...definitions.keys()].map(name => ({name, status:{status:"connected"}}))
  const plugin = {id:"search", state:{status:"active"}, source:{type:"local", path:join(root, "search")}}
  const load = () => connectionPermissions(root, [plugin], servers, definitions)
  const {connections} = load()
  function write(name, body, header) {
    const {file} = connections.find(entry => entry.name === name)
    mkdirSync(dirname(file), {recursive:true})
    writeFileSync(file, (header ?? `version: 1\n`) + body)
  }
  const decide = action => load().decision(action, ["first", "second"])
  return {root, write, decide, definitions, servers, plugin}
}

test("a longer MCP name cannot inherit Narta read access",t=>{
  const {root}=fixture(t)
  for(const name of ["narta-agent","narta-agent_get"]){
    const inventory=connectionPermissions(root,[],[{name,status:{status:"connected"}}],
      new Map([[name,{type:"local",command:[name]}]]))
    assert.equal(inventory.decision("narta-agent_get_task",["*"]).effect,name==="narta-agent"?"allow":"deny")
  }
})

test("ordered files override connection matches, not independent restrictions", async t => {
  const {root,write,definitions,servers,plugin} = fixture(t)
  const connection = await registerConnectionPermissions({
    mcp:{transform:fn=>fn({list:()=>definitions}),list:()=>({data:servers})},
    plugin:{list:()=>({data:[plugin]})}, command:{transform:fn=>fn({add:()=>{}})},
  },root,root,[])
  const guard = connectionGuard(connection)
  const set = (path,body) => {
    const file = join(root,path)
    mkdirSync(dirname(file),{recursive:true})
    writeFileSync(file,body)
  }
  set(".muagba/permissions/base.yaml","version: 1\ndeny: [{tool: docs_read}]\nallow: [{tool: search_read}]")
  const resolve = async action => (await resolveOperation(loadLayers(root,"day"),action,["*"],"build",connection)).effect
  assert.equal(await resolve("docs_read"),"deny")
  for (const effect of ["allow","ask"]) {
    set("opencode.jsonc",JSON.stringify({permissions:[{action:"docs_read",resource:"*",effect}]}))
    assert.equal(await resolve("docs_read"),"deny")
  }
  set("opencode.jsonc","{}")
  write("docs","allow: [{tool: docs_read}]\ndeny: [{tool: docs_write}]")
  assert.equal(await resolve("docs_read"),"allow")
  assert.equal(await resolve("docs_write"),"deny")
  write("search","deny: [{tool: search_write}]\nask: [{tool: search_read}]")
  set("opencode.jsonc",JSON.stringify({permissions:[{action:"search_read",resource:"*",effect:"allow"}]}))
  const search = await resolveOperation(loadLayers(root,"day"),"search_read",["*"],"build",connection)
  assert.equal(search.effect,"ask")
  assert.equal(search.source,join(root,".muagba/permissions/plugins/search.yaml"))
  assert.deepEqual(search.trace.map(match=>match.effect),["allow","ask"])
  write("narta","deny: [{tool: narta_write}]")
  set(".muagba/local/permissions.yaml","version: 1\nallow: [{tool: '*_write'}]")
  for (const action of ["docs_write","search_write"]) {
    assert.equal(await resolve(action),"allow")
    assert.equal(await guard(action,["*"]),undefined)
  }
  assert.equal(await resolve("narta_write"),"allow")
  assert.equal(await guard("narta_write",["*"]),undefined)
  set("opencode.jsonc",JSON.stringify({permissions:[{action:"docs_write",resource:"*",effect:"ask"}]}))
  assert.equal(await resolve("docs_write"),"ask")
  assert.equal((await guard("docs_write",["*"])).effect,"ask")
  set("opencode.jsonc","{}")
  servers[0].status.status = "failed"
  assert.equal(await resolve("docs_write"),"ask")
  servers[0].status.status = "connected"
  write("docs","rules: [{action: docs_write, resource: a, effect: deny}]")
  for (const resources of [["a","b"],["b","a"]]) {
    const result = await resolveOperation(loadLayers(root,"day"),"docs_write",resources,"build",connection)
    assert.equal(result.effect,"ask")
    assert.equal((await guard("docs_write",resources)).effect,"ask")
  }
  definitions.get("docs").command = ["replacement"]
  assert.equal(await resolve("docs_write"),"ask")
  definitions.get("docs").disabled = true
  assert.equal(await resolve("docs_write"),"deny")
  assert.equal((await guard("docs_write",["*"])).effect,"deny")
})

test("MCP and plugin groups use effect priority regardless of YAML key order", t => {
  const {write, decide, plugin} = fixture(t)
  for (const name of ["docs", "search"]) {
    write(name, `deny: [{tool: '${name}_write_all'}]
ask: [{tool: '${name}_write*'}]
allow: [{tool: '${name}_*'}]`)
    assert.equal(decide(`${name}_read`).effect, "allow")
    assert.equal(decide(`${name}_write`).effect, "ask")
    assert.equal(decide(`${name}_write_all`).effect, "deny")
  }
  plugin.state.status = "failed"
  assert.equal(decide("search_read"), undefined)
})

test("narta applies ordinary allow and deny rules", t => {
  const {write, decide} = fixture(t)
  write("narta", "allow: [{tool: 'narta_*'}]\ndeny: [{tool: narta_delete}]")
  assert.equal(decide("narta_get").effect, "allow")
  assert.equal(decide("narta_get").authoritative, true)
  assert.equal(decide("narta_delete").effect, "deny")
  assert.equal(decide("narta-agent_get").effect, "allow")
})

test("unrelated MCP groups preserve matched files and independent restrictions", async t => {
  const {root,write,decide,servers} = fixture(t)
  write("docs","deny: [{tool: docs_delete}]")
  const defaults = join(root,".muagba/defaults/permissions/mcp")
  mkdirSync(defaults,{recursive:true})
  copyFileSync(join(root,".muagba/permissions/mcp/docs.yaml"),join(defaults,"docs.yaml"))
  write("docs","deny: [{tool: docs_write}]")
  assert.equal(decide("docs_delete").layer,"defaults")
  assert.equal(decide("docs_delete").effect,"deny")
  const base = join(root,".muagba/permissions/base.yaml")
  const resolve = async () => (await resolveOperation(loadLayers(root,"day"),"docs_read",["*"],"build",async action=>decide(action))).effect
  for (const effect of ["allow","ask","deny"]) {
    writeFileSync(base,`version: 1\n${effect}: [{tool: docs_read}]`)
    assert.equal(await resolve(),effect)
  }
  mkdirSync(join(root,".muagba/local"))
  writeFileSync(join(root,".muagba/local/permissions.yaml"),"version: 1\nallow: [{tool: docs_read}]")
  assert.equal(await resolve(),"allow")
  assert.equal(decide("docs_write").effect,"deny")
  servers[0].status.status = "failed"
  assert.equal(await resolve(),"ask")
  servers[0].status.status = "connected"
  write("docs","rules: []")
  assert.equal(await resolve(),"ask")
})

test("six ordered files preserve the last matching decision in all 4096 combinations", async t => {
  const {root,write,servers,definitions} = fixture(t)
  const files = ["defaults/permissions/base","permissions/base","permissions/mcp/docs",
    "permissions/roles/build","permissions/day","local/permissions"]
  const effects = ["allow","ask","deny"]
  // Encode the match for each file in one distinct part of the tool name.
  for (const [i,name] of files.entries()) {
    const body = effects.map(effect=>`${effect}: [{tool: 'docs_*L${i}${effect}*'}]`).join("\n")
    if (name === "permissions/mcp/docs") write("docs",body)
    else {
      const file = join(root,".muagba",name+".yaml")
      mkdirSync(dirname(file),{recursive:true})
      writeFileSync(file,"version: 1\n"+body)
    }
  }
  const layers = loadLayers(root,"day")
  const connection = connectionPermissions(root,[],servers,definitions)
  for (let n=0; n<4**files.length; n++) {
    const choices = files.map((_,i)=>effects[Math.floor(n/4**i)%4])
    const action = "docs_"+choices.map((effect,i)=>`L${i}${effect ?? "skip"}`).join("_")
    const result = await resolveOperation(layers,action,["*"],"build",async (a,r)=>connection.decision(a,r))
    assert.equal(result.effect,choices.filter(Boolean).at(-1) ?? "ask",action)
  }
})

test("plugin replacement preserves layer order", async t => {
  const {root,write,plugin,decide} = fixture(t)
  write("search","deny: [{tool: search_delete}]\nallow: [{tool: search_read}]\nask: [{tool: search_sync}]")
  writeFileSync(join(root,".muagba/permissions/base.yaml"),"version: 1\nallow: [{tool: 'search_*'}]")
  mkdirSync(join(root,".muagba/local"))
  writeFileSync(join(root,".muagba/local/permissions.yaml"),"version: 1\nallow: [{tool: 'search_*'}]")
  const resolve = async (action,mode)=>resolveOperation(loadLayers(root,mode),action,["*"],"build",async name=>decide(name))
  assert.equal((await resolve("search_delete","day")).effect,"allow")
  for (const replacement of [
    {type:"local",path:join(root,"replacement")},
    {type:"package",target:"search",version:"2"},
    {type:"package",target:"search"},
  ]) {
    plugin.source = replacement
    for (const mode of ["day","night"]) {
      assert.equal((await resolve("search_delete",mode)).effect,"allow")
      assert.equal((await resolve("search_read",mode)).effect,"allow")
      assert.equal((await resolve("search_sync",mode)).effect,"allow")
      assert.equal((await resolve("search_other",mode)).effect,"allow")
    }
  }
})

test("unrelated project plugin group preserves installed restrictions", t => {
  const {root,write,decide,plugin} = fixture(t)
  write("search","deny: [{tool: search_delete}]")
  const defaults = join(root,".muagba/defaults/permissions/plugins")
  mkdirSync(defaults,{recursive:true})
  copyFileSync(join(root,".muagba/permissions/plugins/search.yaml"),join(defaults,"search.yaml"))
  write("search","ask: [{tool: search_sync}]")
  assert.equal(decide("search_delete")?.effect,"deny")
  assert.equal(decide("search_delete")?.layer,"defaults")
  write("search","allow: [{tool: search_delete}]")
  assert.equal(decide("search_delete")?.effect,"allow")
  plugin.source.path = join(root,"replacement")
  assert.equal(decide("search_delete")?.effect,"allow")
  write("search",`rules:
  - {action: search_delete, resource: "*", effect: deny}
  - {action: search_delete, resource: "*", effect: allow}`)
  copyFileSync(join(root,".muagba/permissions/plugins/search.yaml"),join(defaults,"search.yaml"))
  write("search","ask: [{tool: search_sync}]")
  assert.equal(decide("search_delete")?.effect,"deny")
})

test("group grants survive command changes on connected MCP", t => {
  const {write, decide, definitions, servers} = fixture(t)
  write("docs", "allow: [{tool: docs_read}]")
  assert.equal(decide("docs_read").effect, "allow")
  assert.equal(decide("docs_write").effect, "ask")
  servers[0].status.status = "failed"
  assert.equal(decide("docs_read").effect, "ask")
  servers[0].status.status = "connected"
  definitions.get("docs").command = ["replacement"]
  assert.equal(decide("docs_read").effect, "allow")
  definitions.get("docs").disabled = true
  assert.equal(decide("docs_read").effect, "deny")
})

test("invalid or mixed groups fail closed; legacy YAML keeps last-match semantics", t => {
  const {write, decide} = fixture(t)
  for (const body of [
    "rules: []\nallow: [{tool: '*'}]",
    "allow: [{tool: 'other_*'}]",
    "allow: [{tool: '*', effect: deny}]",
    "allow: ['docs_read']",
  ]) {
    write("docs", body)
    assert.equal(decide("docs_read").effect, "deny", body)
  }
  write("docs", "allow: [{tool: '*'}]", "version: 1\n")
  assert.equal(decide("docs_read").effect, "allow")
  write("docs", `rules:
  - {action: '*', resource: '*', effect: deny}
  - {action: docs_read, resource: '*', effect: allow}`)
  assert.equal(decide("docs_read").effect, "allow")
  assert.equal(decide("docs_write").effect, "deny")
})
