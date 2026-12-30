import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { execFileSync, spawnSync } from "node:child_process"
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

test("ECMAScript pattern whitespace, escapes and classes match Python", () => {
  const cases = JSON.parse(readFileSync(new URL("../../tests/fixtures/configuration/patterns.json", import.meta.url), "utf8"))
  for (const { pattern, valid, invalid } of cases) {
    const schema = { type: "object", properties: { label: { type: "string", pattern } } }
    for (const label of valid) validateConfiguration({ label }, schema, file)
    for (const label of invalid) {
      assert.throws(() => validateConfiguration({ label }, schema, file), /\/label:/, `${pattern}: ${JSON.stringify(label)}`)
    }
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
  const file = "orchestration/routing.yaml"
  const old = {...manifest,muagbaVersion:"0.7.2",schemaVersions:{[file]:1,"checks/workflow.yaml":1}}
  requireConfigurationSchema(old,file,"0.8.0",[1])
  assert.throws(()=>requireConfigurationSchema(old,file,"0.8.0",[2]),/версия схемы/)
  assert.throws(()=>requireConfigurationSchema(old,"checks/workflow.yaml","0.8.0",[1]),/несовместима/)
  assert.throws(()=>requireConfigurationSchema(old,file,"0.9.0",[1]),/несовместима/)
  for (const muagbaVersion of ["0.8.0","0.8.1"]) {
    for (const path of ["config.yaml",file,"checks/workflow.yaml"]) {
      const previous = {...manifest,muagbaVersion,schemaVersions:{[path]:1}}
      requireConfigurationSchema(previous,path,"0.9.0",[1])
      previous.schemaVersions[path]=2
      assert.throws(()=>requireConfigurationSchema(previous,path,"0.9.0",[1,2]),/несовместима/)
    }
  }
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

function setupGitProject(t) {
  const project = mkdtempSync(join(tmpdir(), "muagba-config-setup-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  execFileSync("git", ["init", "-q", "--template=", project])
  for (const dir of ["local", "runtime"]) {
    mkdirSync(join(project, ".muagba", dir), { recursive: true })
  }
  return project
}

function assertGitIgnores(project, dir, ignored) {
  const path = `.muagba/${dir}`
  const result = spawnSync("git", ["-C", project, "-c", "core.excludesFile=/dev/null", "check-ignore", "--quiet", path])
  assert.equal(result.status, ignored ? 0 : 1, `git check-ignore ${path}: ${result.stderr}`)
}

test("initial setup creates a manifest and excludes local and runtime directories from Git", async t => {
  const project = setupGitProject(t)
  const setup = configurationSetupTool(project)
  await setup.execute()
  assert.deepEqual(readProjectManifest(project).schemaVersions, { "config.yaml": 1 })
  assert.match(readFileSync(join(project, ".muagba/config.yaml"), "utf8"), /\.\/defaults\/config.yaml/)
  assertGitIgnores(project, "local", true)
  assertGitIgnores(project, "runtime", true)
})

test("setup rejects commented, quoted and overridden ignore rules without rewriting the file", async t => {
  for (const [name, content, local, runtime] of [
    ["comment", "#/local/\n/runtime/\n", false, true],
    ["quotes", '"/local/"\n"/runtime/"\n', false, false],
    ["inline text", "/local/ # private\n/runtime/\n", false, true],
    ["wildcard exception", "/local/\n/runtime/\n!/*/\n", false, false],
  ]) {
    await t.test(name, async t => {
      const project = setupGitProject(t)
      const ignore = join(project, ".muagba/.gitignore")
      writeFileSync(ignore, content)
      assertGitIgnores(project, "local", local)
      assertGitIgnores(project, "runtime", runtime)
      await assert.rejects(configurationSetupTool(project).execute(), /\/local\/ и \/runtime\//)
      assert.equal(readFileSync(ignore, "utf8"), content)
      assert.equal(readProjectManifest(project), undefined)
    })
  }
})

test("setup preserves complete ignore rules with CRLF, comments and no terminal newline", async t => {
  const project = setupGitProject(t)
  const ignore = join(project, ".muagba/.gitignore")
  const content = "\uFEFF!/*/\r\n/runtime/  \r\n# Keep defaults tracked\r\n/local/"
  writeFileSync(ignore, content)
  assertGitIgnores(project, "local", true)
  assertGitIgnores(project, "runtime", true)
  await configurationSetupTool(project).execute()
  assert.equal(readFileSync(ignore, "utf8"), content)
})

test("repeated setup restores only a missing ignore file for a valid manifest", async t => {
  const project = setupGitProject(t)
  const setup = configurationSetupTool(project)
  await setup.execute()
  const manifest = join(project, ".muagba/manifest.json")
  const defaults = join(project, ".muagba/defaults/config.yaml")
  const config = join(project, ".muagba/config.yaml")
  const ignore = join(project, ".muagba/.gitignore")
  writeFileSync(config, "# user note\n")
  const unchanged = [manifest, defaults, config].map(path => readFileSync(path, "utf8"))
  unlinkSync(ignore)
  assertGitIgnores(project, "local", false)
  assertGitIgnores(project, "runtime", false)
  await setup.execute()
  assertGitIgnores(project, "local", true)
  assertGitIgnores(project, "runtime", true)
  assert.deepEqual([manifest, defaults, config].map(path => readFileSync(path, "utf8")), unchanged)

  unlinkSync(ignore)
  writeFileSync(defaults, "# damaged defaults\n")
  await assert.rejects(setup.execute(), /базовые настройки изменены/)
  assert.equal(existsSync(ignore), false)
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
