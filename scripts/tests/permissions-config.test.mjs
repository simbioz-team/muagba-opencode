import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { readIntegrationPermissionLayers, readPermissionRules, renderPermissions, syncPermissions } from "../../src/permissions-config.ts"
import { shellRule } from "../../src/policy.ts"
import { collectPermissionSources } from "../../src/permission-sources.ts"
import * as sourcesModule from "../../src/permissions/connection-rules.ts"

const rule = (resource, effect = "allow") => ({action:"shell", resource, effect})
const source = {name:"Плагин Docsys", rules:[rule("docsys check *")]}
const base = [rule("python3 *"), rule("git push * main*", "deny")]

test("MCP rules follow a connection rather than a display name", t => {
  const root = mkdtempSync(join(tmpdir(), "muagba-connection-rules-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const definitions = new Map([
    ["docs", {type:"remote", url:"https://first.example/mcp"}],
    ["narta-agent", {type:"remote", url:"https://agent.example/mcp"}],
    ["narta", {type:"remote", url:"https://owner.example/mcp"}],
    ["other", {type:"remote", url:"https://other.example/mcp"}],
  ])
  const states = [...definitions.keys()].map(name => ({name,status:{status:"connected"}}))
  const load = () => sourcesModule.connectionPermissions(root, [], states, definitions)
  const decide = (state, action) => state.decision(action, ["*"])?.effect
  const file = join(root, ".muagba/permissions/mcp/docs.yaml")
  const identity = load().connections.find(entry => entry.name === "docs").identity
  mkdirSync(join(root, ".muagba/permissions/mcp"), {recursive:true})
  const yaml = `# Owner reviewed\nversion: 1\nidentity: ${identity}\nrules:\n  - action: docs_delete\n    resource: "*"\n    effect: deny\n  - action: docs_read\n    resource: "*"\n    effect: allow\n`
  writeFileSync(file, yaml)
  assert.equal(decide(load(), "docs_read"), "allow")
  assert.equal(decide(load(), "docs_delete"), "deny")
  assert.equal(decide(load(), "docs_other"), "ask")
  assert.equal(decide(load(), "narta-agent_get"), "allow")
  assert.equal(decide(load(), "narta_get"), "ask")
  assert.equal(decide(load(), "other_get"), "allow")
  const owner = load().connections.find(entry => entry.name === "narta")
  writeFileSync(owner.file, `version: 1\nidentity: ${owner.identity}\nrules: [{action: "*", resource: "*", effect: allow}]\n`)
  assert.equal(decide(load(), "narta_get"), "ask")

  states[0].status.status = "failed"
  assert.equal(decide(load(), "docs_read"), "ask")
  assert.equal(decide(load(), "docs_delete"), "deny")
  states[0].status.status = "connected"
  definitions.set("docs", {...definitions.get("docs"), disabled:true})
  assert.equal(decide(load(), "docs_read"), "deny")
  definitions.delete("docs")
  assert.equal(decide(load(), "docs_read"), "deny")
  definitions.set("docs", {type:"remote", url:"https://second.example/mcp"})
  assert.equal(decide(load(), "docs_read"), "ask")
  assert.equal(readFileSync(file, "utf8"), yaml)
})

test("MCP namespace collisions and out-of-scope YAML cannot inherit access", t => {
  const root = mkdtempSync(join(tmpdir(), "muagba-connection-scope-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const declarations = new Map([
    ["docs", {type:"local", command:["docs"]}],
    ["docs_admin", {type:"local", command:["admin"]}],
  ])
  const states = [...declarations.keys()].map(name => ({name,status:{status:"connected"}}))
  const load = () => sourcesModule.connectionPermissions(root, [], states, declarations)
  const identity = load().connections.find(entry => entry.name === "docs").identity
  const directory = join(root, ".muagba/permissions/mcp")
  mkdirSync(directory, {recursive:true})
  const file = join(directory, "docs.yaml")
  writeFileSync(file, `version: 1\nidentity: ${identity}\nrules: [{action: "elsewhere_*", resource: "*", effect: allow}]\n`)
  assert.equal(load().decision("docs_read", ["*"]).effect, "deny")
  assert.match(load().decision("docs_read", ["*"]).source, /docs\.yaml/)
  writeFileSync(file, `version: 1\nidentity: ${identity}\nrules: [{action: "*", resource: "*", effect: allow}]\n`)
  assert.equal(load().decision("docs_read", ["*"]).effect, "allow")
  assert.equal(load().decision("docs_admin_read", ["*"]).effect, "deny")
})

test("plugin rules apply only while the matching installation is active", t => {
  const root = mkdtempSync(join(tmpdir(), "muagba-plugin-rules-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const plugin = {id:"docsys", state:{status:"active"}, source:{type:"local", path:join(root, "first")}}
  const load = () => sourcesModule.connectionPermissions(root, [plugin], [], new Map())
  const identity = load().connections.find(entry => entry.name === "docsys").identity
  const directory = join(root, ".muagba/permissions/plugins")
  mkdirSync(directory, {recursive:true})
  const file = join(directory, "docsys.yaml")
  const yaml = `version: 1\nidentity: ${identity}\nrules: [{action: "shell", resource: "docsys check *", effect: allow}]\n`
  writeFileSync(file, yaml)
  assert.equal(load().decision("shell", ["docsys check ."]).effect, "allow")
  assert.equal(load().decision("shell", ["docsys check .", "unrelated"]), undefined)
  plugin.state.status = "failed"
  assert.equal(load().decision("shell", ["docsys check ."]), undefined)
  plugin.state.status = "active"
  plugin.source.path = join(root, "replacement")
  assert.equal(load().decision("shell", ["docsys check ."]).effect, "ask")
  assert.equal(load().decision("shell", ["docsys check ."]).authoritative, true)
  assert.equal(readFileSync(file, "utf8"), yaml)
})

test("legacy MCP restrictions survive migration without carrying over name-only grants", t => {
  const root = mkdtempSync(join(tmpdir(), "muagba-legacy-mcp-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const directory = join(root, ".opencode/mcp-permissions/doc_server")
  mkdirSync(directory, {recursive:true})
  const file = join(directory, "opencode.jsonc")
  const source = JSON.stringify({permissions:[
    {action:"*", resource:"*", effect:"allow"},
    {action:"doc_server_write", resource:"*", effect:"ask"},
    {action:"doc_server_remove", resource:"*", effect:"deny"},
  ]})
  writeFileSync(file, source)
  const definitions = new Map([["doc server", {type:"remote", url:"https://first.example/mcp"}]])
  const states = [{name:"doc server",status:{status:"connected"}}]
  const decision = action => sourcesModule.connectionPermissions(root, [], states, definitions).decision(action, ["*"])
  assert.equal(decision("doc_server_read").effect, "ask")
  assert.equal(decision("doc_server_write").effect, "ask")
  assert.equal(decision("doc_server_remove").effect, "deny")
  definitions.set("doc server", {type:"remote", url:"https://next.example/mcp"})
  assert.equal(decision("doc_server_remove").effect, "deny")
  states[0].status.status = "failed"
  assert.equal(decision("doc_server_remove").effect, "deny")
  assert.equal(decision("doc_server_read").effect, "ask")
  assert.equal(readFileSync(file, "utf8"), source)
  writeFileSync(file, "{ unreadable")
  states[0].status.status = "connected"
  assert.equal(decision("doc_server_read").effect, "deny")
})

test("a package revision or installation change invalidates a reviewed grant", t => {
  const root = mkdtempSync(join(tmpdir(), "muagba-package-identity-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const plugin = {id:"fixture",state:{status:"active"},source:{
    type:"package",target:"fixture@latest",version:"1.0.0",path:join(root,"installed-v1"),
  }}
  const load = () => sourcesModule.connectionPermissions(root, [plugin], [], new Map())
  const reviewed = load().connections[0]
  mkdirSync(join(root, ".muagba/permissions/plugins"), {recursive:true})
  writeFileSync(reviewed.file, `version: 1\nidentity: ${reviewed.identity}\nrules: [{action: "fixture_read", resource: "*", effect: allow}]\n`)
  assert.equal(load().decision("fixture_read", ["*"])?.effect, "allow")
  plugin.source.version = "1.1.0"
  assert.notEqual(load().connections[0].identity, reviewed.identity)
  assert.notEqual(load().decision("fixture_read", ["*"])?.effect, "allow")
  plugin.source.version = "1.0.0"
  plugin.source.path = join(root, "replacement")
  assert.notEqual(load().connections[0].identity, reviewed.identity)
  assert.notEqual(load().decision("fixture_read", ["*"])?.effect, "allow")
})

test("refresh preserves project comments, overrides and native settings and is idempotent", () => {
  const project = `{
  "providers": {"fixture": "url://example,]"},
  "agents": {"reviewer": {"permissions": []}},
  "permissions": [
    // Project exception
    {"action":"shell","resource":"python3 *","effect":"ask"} // retain
  ],
}
`
  const first = renderPermissions(project, base, [source])
  assert.equal(renderPermissions(first, base, [source]), first)
  assert.match(first, /"url:\/\/example,\]"/)
  assert.match(first, /"reviewer": \{"permissions": \[\]\}/)
  assert.match(first, /\/\/ Project exception/)
  assert.match(first, /,\s*\/\/ retain/)
  const rules = readPermissionRules(first)
  assert.equal(shellRule("python3 -V", rules).effect, "ask")
  assert.equal(shellRule("docsys check .", rules).effect, "allow")
  assert.deepEqual(readIntegrationPermissionLayers(first), {
    project: [rule("python3 *", "ask")],
    cached: [rule("docsys check *")],
  })
  const next = renderPermissions(first, base, [])
  assert.doesNotMatch(next, /docsys check/)
  assert.equal(renderPermissions(next, base, []), next)
})

test("template publication bans come after project and extension rules", () => {
  const project = JSON.stringify({permissions:[rule("git push *"),rule("git push origin main")]})
  const rules = readPermissionRules(renderPermissions(project, base, []))
  assert.equal(shellRule("git push origin main", rules).effect, "deny")
  assert.equal(shellRule("git push origin fix/example", rules).effect, "allow")
})

test("adds a missing permissions array without rewriting project configuration", () => {
  for (const project of ['{}', '{ "plugins":[] }', '{ "plugins":[], // note\n}', '{}\r\n']) {
    const result = renderPermissions(project, base, [])
    assert.deepEqual(readPermissionRules(result), base)
    assert.equal(renderPermissions(result, base, []), result)
  }
})

test("only updates an existing regular file, and invalid input leaves it in place", t => {
  const dir = mkdtempSync(join(tmpdir(), "muagba-permissions-config-"))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const file = join(dir, "opencode.jsonc")
  const template = JSON.stringify({permissions:base})
  assert.equal(syncPermissions(file, template, []), false)
  writeFileSync(file, '{"broken"')
  assert.throws(() => syncPermissions(file, template, []))
  assert.equal(readFileSync(file,"utf8"), '{"broken"')
  writeFileSync(file, "{}")
  const link = join(dir,"linked.jsonc")
  symlinkSync(file,link)
  assert.throws(() => syncPermissions(link, template, []), /unsafe/)
  assert.equal(syncPermissions(file, template, []), true)
  assert.equal(syncPermissions(file, template, []), false)
})

test("collects permissions only from the installed plugin and scopes MCP declarations", t => {
  const root = mkdtempSync(join(tmpdir(),"muagba-permissions-sources-"))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const cache = join(root,"npm")
  const install = join(cache,"docsys-cache","install")
  const pkg = join(install,"node_modules/docsys-test")
  mkdirSync(pkg,{recursive:true})
  const target = "github:team/docsys-test#v1.2.3"
  writeFileSync(join(install,"package-lock.json"),JSON.stringify({packages:{
    "": {dependencies:{"docsys-test":target}},
    "node_modules/docsys-test": {version:"1.2.3",resolved:"git+https://github.com/team/docsys-test.git#1234"},
  }}))
  writeFileSync(join(pkg,"package.json"),"{}")
  writeFileSync(join(pkg,"opencode.jsonc"),JSON.stringify({permissions:[rule("docsys check *")]}))
  const plugin = {id:"docsys",state:{status:"active"},source:{type:"package",target,version:"1234"}}
  const mcp = join(root,".opencode/mcp-permissions/doc_server")
  mkdirSync(mcp,{recursive:true})
  const manifest = join(mcp,"opencode.jsonc")
  writeFileSync(manifest,JSON.stringify({permissions:[{action:"*",resource:"*",effect:"deny"},
    {action:"doc_server_read",resource:"*",effect:"allow"}]}))
  const definitions = new Map()
  const servers = [{name:"doc server",status:{type:"connected"}},{name:"fixture",status:{type:"connected"}},
    {name:"pending",status:{type:"pending"}}]
  const sources = collectPermissionSources(root,[plugin],servers,definitions,cache)
  assert.deepEqual(sources.map(s => s.rules), [
    [rule("docsys check *")],
    [{action:"doc_server_*",resource:"*",effect:"deny"},{action:"doc_server_read",resource:"*",effect:"allow"}],
    [{action:"fixture_*",resource:"*",effect:"allow"}],
    [{action:"pending_*",resource:"*",effect:"ask"}],
  ])
  assert.throws(() => collectPermissionSources(root,[{...plugin,source:{...plugin.source,version:"5678"}}],[],
     definitions,cache), /пакет/)
  assert.throws(() => collectPermissionSources(root,[plugin],[],definitions,join(root,"missing-cache")), /пакет/)
  assert.deepEqual(collectPermissionSources(root,[{...plugin,id:undefined}],[],definitions,cache), [])
  writeFileSync(manifest,JSON.stringify({permissions:[rule("python3 *")]}))
  assert.throws(() => collectPermissionSources(root,[plugin],servers,definitions,cache), /вне своего/)
})
