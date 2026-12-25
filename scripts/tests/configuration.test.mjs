import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  parseConfiguration,
  resolveConfiguration,
  validateConfiguration,
  writeOverrideValue,
} from "../../src/configuration/index.ts"
import {
  initializeProjectConfiguration,
  readProjectManifest,
  requireConfigurationSchema,
} from "../../src/configuration/manifest.ts"

const fixture = JSON.parse(readFileSync(new URL("../../tests/fixtures/configuration/read.json", import.meta.url), "utf8"))
const file = ".muagba/example.yaml"

test("valid YAML uses the same configuration values as Python", () => {
  for (const { yaml, value } of fixture.valid) {
    const parsed = parseConfiguration(yaml, file)
    assert.deepEqual(parsed, value)
    validateConfiguration(parsed, fixture.schema, file)
  }
})

test("invalid YAML and values identify the same file and field as Python", () => {
  for (const { yaml, field } of fixture.invalid) {
    assert.throws(() => {
      validateConfiguration(parseConfiguration(yaml, file), fixture.schema, file)
    }, (error) => error.message.startsWith(`${file}: ${field}:`), yaml)
  }
})

test("layers preserve provenance and apply project limits", () => {
  const { schema, base, project, local, launch, expected } = JSON.parse(
    readFileSync(new URL("../../tests/fixtures/configuration/merge.json", import.meta.url), "utf8"),
  )
  const checkOverride = (baseline, candidate) => candidate.limit > baseline.limit
    ? { field: "/limit", message: "превышен лимит проекта" }
    : undefined
  assert.deepEqual(resolveConfiguration(schema, base, project, [local], checkOverride), expected)
  assert.throws(() => resolveConfiguration(schema, base, project, [local, launch], checkOverride), /launch: \/limit/)
  assert.throws(() => resolveConfiguration(schema, base, project, [local]), /local.yaml/)
})

test("project defaults are stable and overrides link to their files", t => {
  const project = mkdtempSync(join(tmpdir(), "muagba-config-project-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  assert.equal(readProjectManifest(project), undefined)
  const paths = { base: join(project, ".muagba/defaults/checks/workflow.yaml"),
    user: join(project, ".muagba/checks/workflow.yaml") }
  const definitions = [{ path: "checks/workflow.yaml", description: "Настройки проверок",
    example: "timeout: 60", defaults: "timeout: 30\n", schemaVersion: 1, schema: fixture.schema }]
  const manifest = initializeProjectConfiguration(project, "0.6.1", definitions)
  assert.equal(readFileSync(paths.base, "utf8"), "timeout: 30\n")
  assert.match(readFileSync(paths.user, "utf8"), /\.\.\/defaults\/checks\/workflow\.yaml/)
  writeFileSync(paths.user, "# Параметр проекта\ntimeout: 50\n")
  assert.deepEqual(initializeProjectConfiguration(project, "0.7.0", definitions), manifest)
  assert.equal(readFileSync(paths.user, "utf8"), "# Параметр проекта\ntimeout: 50\n")
  requireConfigurationSchema(manifest, "checks/workflow.yaml", [1])
  assert.throws(() => requireConfigurationSchema(manifest, "checks/workflow.yaml", [2]), /версия схемы 1/)
  writeFileSync(paths.base, "timeout: 60\n")
  assert.throws(() => readProjectManifest(project), /базовые настройки изменены/)
})

test("overrides retain comments and neighboring values", () => {
  const initial = "# Настройки проекта\nquick:\n  # Интервал\n  timeout: 30\n  enabled: true\n"
  const next = writeOverrideValue(initial, ["quick", "timeout"], 60, file)
  assert.match(next, /# Настройки проекта/)
  assert.match(next, /# Интервал/)
  assert.deepEqual(parseConfiguration(next, file), { quick: { timeout: 60, enabled: true } })
})
