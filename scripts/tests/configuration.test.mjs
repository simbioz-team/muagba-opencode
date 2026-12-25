import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  parseConfiguration,
  resolveConfiguration,
  validateConfiguration,
  writeOverrideValue,
} from "../../src/configuration/index.ts"
import { configurationSetupTool } from "../../src/configuration/setup.ts"
import {
  initializeProjectConfiguration,
  readProjectConfiguration,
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
  requireConfigurationSchema(manifest, "checks/workflow.yaml", "0.6.1", [1])
  requireConfigurationSchema(manifest, "checks/workflow.yaml", "0.6.2", [1])
  assert.throws(() => requireConfigurationSchema(manifest, "checks/workflow.yaml", "99.0.0", [1]), /несовместима/)
  assert.throws(() => requireConfigurationSchema(manifest, "checks/workflow.yaml", "0.6.1", [2]), /версия схемы 1/)
  unlinkSync(paths.user)
  assert.deepEqual(readProjectConfiguration(project, "checks/workflow.yaml", "0.6.1", [1], fixture.schema), {
    value: { timeout: 30 },
    sources: { "/timeout": paths.base },
  })
  writeFileSync(paths.base, "timeout: 60\n")
  assert.throws(() => readProjectManifest(project), /базовые настройки изменены/)
})

test("overrides retain comments and neighboring values", () => {
  const initial = "# Настройки проекта\nquick:\n  # Интервал\n  timeout: 30\n  enabled: true\n"
  const next = writeOverrideValue(initial, ["quick", "timeout"], 60, file)
  assert.match(next, /# Настройки проекта/)
  assert.match(next, /# Интервал/)
  assert.deepEqual(parseConfiguration(next, file), { quick: { timeout: 60, enabled: true } })
  const list = writeOverrideValue("checks: lint # user note\n", ["checks"], ["lint", "types"], file)
  assert.match(list, /# user note/)
  assert.deepEqual(parseConfiguration(list, file), { checks: ["lint", "types"] })
})

test("configuration errors use the layer that contributed the value", () => {
  const base = { file: "defaults.yaml", values: { timeout: 0 } }
  const project = { file: "project.yaml", values: {} }
  assert.throws(() => resolveConfiguration(fixture.schema, base, project), /defaults.yaml: \/timeout/)
  validateConfiguration({ contact: "label" }, {
    type: "object", properties: { contact: { type: "string", format: "email" } },
  }, file)
})

test("initial setup creates a manifest and excludes local data from Git", async t => {
  const project = mkdtempSync(join(tmpdir(), "muagba-config-setup-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  execFileSync("git", ["init", "-q", project])
  await configurationSetupTool(project).execute()
  assert.deepEqual(readProjectManifest(project).schemaVersions, { "config.yaml": 1 })
  assert.match(readFileSync(join(project, ".muagba/config.yaml"), "utf8"), /\.\/defaults\/config.yaml/)
  const local = ".muagba/local/demo.yaml"
  mkdirSync(join(project, ".muagba/local"))
  writeFileSync(join(project, local), "demo: true\n")
  assert.equal(execFileSync("git", ["-C", project, "check-ignore", local], { encoding: "utf8" }).trim(), local)
})

test("initial setup validates existing project files before writing the manifest", async t => {
  const project = mkdtempSync(join(tmpdir(), "muagba-config-setup-invalid-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const directory = join(project, ".muagba")
  mkdirSync(directory)
  writeFileSync(join(directory, "config.yaml"), "unexpected: true\n")
  await assert.rejects(configurationSetupTool(project).execute(), /\/unexpected/)
  assert.equal(existsSync(join(directory, "manifest.json")), false)
  assert.equal(existsSync(join(directory, "defaults")), false)
  writeFileSync(join(directory, ".gitignore"), "/cache/\n")
  await assert.rejects(configurationSetupTool(project).execute(), /\/local\/ и \/runtime\//)
})

test("conflicting destinations are rejected before creating defaults", t => {
  const project = mkdtempSync(join(tmpdir(), "muagba-config-collision-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const check = { path: "checks.yaml", description: "Checks", example: "{}",
    defaults: "{}\n", schema: fixture.schema, schemaVersion: 1 }
  assert.throws(() => initializeProjectConfiguration(project, "0.6.1", [
    check, { ...check, path: "checks.yaml/one.yaml" },
  ]), /служебный путь/)
  assert.equal(existsSync(join(project, ".muagba")), false)
  mkdirSync(join(project, ".muagba/checks.yaml"), { recursive: true })
  assert.throws(() => initializeProjectConfiguration(project, "0.6.1", [check]), /другим типом файла/)
  assert.equal(existsSync(join(project, ".muagba/defaults")), false)
})
