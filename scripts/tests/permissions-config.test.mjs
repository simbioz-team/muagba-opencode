import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { readPermissionRules, renderPermissions, syncPermissions } from "../../src/permissions-config.ts"
import { shellRule } from "../../src/policy.ts"
import { collectPermissionSources } from "../../src/permission-sources.ts"

const rule = (resource, effect = "allow") => ({action:"shell", resource, effect})
const source = {name:"Docsys", rules:[rule("docsys check *")]}
const base = [rule("python3 *"), rule("git push * main*", "deny")]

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
