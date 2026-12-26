import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { connectionPermissions } from "../../src/permissions/connection-rules.ts"

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "muagba-groups-"))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const definitions = new Map(["docs", "narta", "narta-agent"].map(name => [name, {type:"local", command:[name]}]))
  const servers = [...definitions.keys()].map(name => ({name, status:{status:"connected"}}))
  const plugin = {id:"search", state:{status:"active"}, source:{type:"local", path:join(root, "search")}}
  const load = () => connectionPermissions(root, [plugin], servers, definitions)
  const {connections} = load()
  function write(name, body, header) {
    const {file, identity} = connections.find(entry => entry.name === name)
    mkdirSync(dirname(file), {recursive:true})
    writeFileSync(file, (header ?? `version: 1\nidentity: ${identity}\n`) + body)
  }
  const decide = action => load().decision(action, ["first", "second"])
  return {write, decide, definitions, servers, plugin}
}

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

test("owner confirmation survives explicit grants and leaves agent and deny independent", t => {
  const {write, decide} = fixture(t)
  write("narta", "allow: [{tool: 'narta_*'}]\ndeny: [{tool: narta_delete}]")
  assert.equal(decide("narta_get").effect, "ask")
  assert.equal(decide("narta_get").authoritative, true)
  assert.equal(decide("narta_delete").effect, "deny")
  assert.equal(decide("narta-agent_get").effect, "allow")
})

test("group grants require a live matching MCP identity", t => {
  const {write, decide, definitions, servers} = fixture(t)
  write("docs", "allow: [{tool: docs_read}]")
  assert.equal(decide("docs_read").effect, "allow")
  assert.equal(decide("docs_write").effect, "ask")
  servers[0].status.status = "failed"
  assert.equal(decide("docs_read").effect, "ask")
  servers[0].status.status = "connected"
  definitions.get("docs").command = ["replacement"]
  assert.equal(decide("docs_read").effect, "ask")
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
  assert.equal(decide("docs_read").effect, "deny")
  write("docs", `rules:
  - {action: '*', resource: '*', effect: deny}
  - {action: docs_read, resource: '*', effect: allow}`)
  assert.equal(decide("docs_read").effect, "allow")
  assert.equal(decide("docs_write").effect, "deny")
})
