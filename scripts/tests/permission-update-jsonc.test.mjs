import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { readPermissionRules, renderPermissions } from "../../src/permissions-config.ts"
import { planJsonc } from "../../src/permissions/update-jsonc.ts"

const template = readFileSync(new URL("../../template/opencode.jsonc", import.meta.url), "utf8")
const base = readPermissionRules(template)
const changed = template.replace('"pwd *"', '"pwd -P"').replace('"*.env"', '"*.env.*"')
const local = {action: "shell", resource: "PRIVATE", effect: "ask"}
const project = `\uFEFF{ // PRIVATE
  "permissions": [ // comment
    ${JSON.stringify(local)}, // PRIVATE
  ],
  "mcp": {"name": {"token": "PRIVATE"}},
}`
const compiled = renderPermissions(project, base, [
  {name: "MCP PRIVATE", rules: [{...local, action: "docs_read"}]},
  {name: "Плагин PRIVATE", rules: [{...local, action: "docsys"}]},
])

test("0.8.0 with local overrides upgrades diagnostics without replacing project decisions",()=>{
  const prior = base.filter(rule=>!/^(?:df |free |nproc |uptime |systemctl |git (?:ls-tree|check-ignore) )/.test(rule.resource))
  const own = '{"permissions":[{"action":"shell","resource":"df *","effect":"ask"},{"action":"shell","resource":"pwd *","effect":"allow"}]}'
  const text = renderPermissions(own,prior,[])
  for (const source of [text,text.replaceAll("\n","\r\n")]) {
    const update=planJsonc(source,template)
    assert.equal(update.compatible,false)
    assert.ok(update.diff.some(line=>line.includes("systemctl --user status")))
    assert.ok(update.diff.every(line=>line.startsWith("+")))
    assert.equal(readPermissionRules(update.text).filter(r=>r.resource==="df *").at(-1).effect,"ask")
    assert.deepEqual(readPermissionRules(update.text),readPermissionRules(renderPermissions(own,base,[])))
    assert.deepEqual(planJsonc(update.text,template,update.fingerprint).diff,[])
    assert.throws(()=>planJsonc(source.replace('"ls *"','"other"'),template))
  }
})

test("plain array and generated blocks: byte boundaries, minimal diff and replay", () => {
  for (const original of [template.replace("{", '{ "token":"PRIVATE",'), compiled]) {
    for (const text of [original, original.replaceAll("\n", "\r\n")]) {
      const noop = planJsonc(text, template)
      assert.equal(noop.text, text)
      assert.equal(noop.compatible, true)
      assert.deepEqual(noop.diff, [])
      const update = planJsonc(text, changed)
      assert.equal(update.text, text.replace('"pwd *"', '"pwd -P"').replace('"*.env"', '"*.env.*"'))
      assert.equal(update.compatible, false)
      assert.equal(update.diff.length, 4)
      assert.doesNotMatch(update.diff.join("\n"), /PRIVATE/)
      assert.notEqual(update.fingerprint, noop.fingerprint)
      assert.throws(() => planJsonc(update.text, changed))
      const replay = planJsonc(update.text, changed, update.fingerprint)
      assert.deepEqual(replay, {...update, compatible: true, diff: []})
    }
  }
})

test("fingerprint excludes project and integration settings but covers managed comments", () => {
  const first = planJsonc(compiled, changed)
  const edited = first.text.replaceAll("PRIVATE", "NEW").replace("// comment", "// comment\r\n")
  const second = planJsonc(edited, changed, first.fingerprint)
  assert.equal(second.text, edited)
  assert.equal(second.fingerprint, first.fingerprint)
  assert.throws(() => planJsonc(edited.replace("Шаблон", "PRIVATE"), changed, first.fingerprint))
  assert.throws(() => planJsonc(edited.replace('"pwd -P"', '"PRIVATE"'), changed, first.fingerprint))
})

test("deduplicated defaults require a verifiable baseline", () => {
  const text = renderPermissions(JSON.stringify({permissions:[base[0]]}), base, [])
  const first = planJsonc(text, template)
  assert.equal(first.text, text)
  assert.equal(planJsonc(text, changed, first.fingerprint).compatible, false)
  assert.throws(() => planJsonc(text.replace('"pwd *"', '"PRIVATE"'), template))
})

test("order and effects matter; a comment-only change is compatible", () => {
  const rules = base.slice()
  ;[rules[0], rules[1]] = [rules[1], rules[0]]
  for (const text of [compiled, template]) {
    assert.equal(planJsonc(text, JSON.stringify({permissions:rules})).compatible, false)
    assert.equal(planJsonc(text, template.replace('"allow"', '"ask"')).compatible, false)
    const cosmetic = planJsonc(text, template.replace("навигация", "переходы"))
    assert.equal(cosmetic.compatible, true)
    assert.deepEqual(cosmetic.diff, [])
  }
})

test("unknown, edited and ambiguous documents fail without disclosing input", () => {
  const end = "    // muagba:конец"
  for (const text of [
    "{}", project, '{"permissions": []}', '{"token": PRIVATE}',
    template.replace("навигация", "PRIVATE"),
    compiled.replace('"pwd *"', '"PRIVATE"'),
    compiled.replace(end, ""), compiled.replace(end, end + "\n" + end),
    compiled.replace(end, `/*\n${end}\n*/`),
    compiled.replace(end, `/*\n    // MCP PRIVATE\n*/\n${end}`),
    compiled.replace("// comment", "// muagba:unknown"),
    compiled.replace('"permissions"', '"permissions": [], "permissio\\u006es"'),
    compiled.replace('"resource":"PRIVATE"', '"resource":"PRIVATE","resource":"x"'),
    compiled.replace(end, `${end}\n    // PRIVATE\n${end}`),
    compiled.replace('"permissions": [', `"permissions": [\n    ${JSON.stringify(local)},`),
  ]) {
    assert.throws(() => planJsonc(text, template), error =>
      error.message.includes("opencode.jsonc") && !error.message.includes("PRIVATE"))
  }
})
