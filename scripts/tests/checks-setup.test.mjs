import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { withChecksSetup } from "../../src/checks/setup.ts"
import { configurationSetupTool } from "../../src/configuration/setup.ts"
import { orchestrationDefinitions } from "../../src/orchestration/configuration.ts"

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "muagba-checks-setup-"))
  execFileSync("git", ["init", "-q", root])
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test("clean setup registers checks together with the existing definitions and executable launcher", async t => {
  const root = project(t)
  const tool = configurationSetupTool(root, orchestrationDefinitions, withChecksSetup)
  const { content } = await tool.execute()
  const manifest = JSON.parse(content)
  for (const name of ["config", "checks", "groups", "workflow", "readiness"]) {
    assert.equal(manifest.schemaVersions[`checks/${name}.yaml`], 1)
    assert.match(readFileSync(join(root, `.muagba/checks/${name}.yaml`), "utf8"), /Базовые настройки:/)
  }
  assert.ok(manifest.schemaVersions["orchestration/config.yaml"])
  assert.ok(statSync(join(root, ".opencode/check.sh")).mode & 0o100)
  assert.ok(statSync(join(root, ".opencode/plugin-root")).mode & 0o100)
  const override = join(root, ".muagba/checks/checks.yaml")
  writeFileSync(override, "# Решение проекта\n{}\n")
  assert.deepEqual(await tool.execute(), { content })
  assert.equal(readFileSync(override, "utf8"), "# Решение проекта\n{}\n")
})

test("setup refuses a pending update without writing configuration or entry points", async t => {
  const root = project(t)
  writeFileSync(join(root, ".git/muagba-checks-pending.json"), "{}")
  const tool = configurationSetupTool(root, orchestrationDefinitions, withChecksSetup)
  await assert.rejects(tool.execute(), /Незавершённое обновление/)
  assert.ok(!existsSync(join(root, ".muagba")))
  assert.ok(!existsSync(join(root, ".opencode")))
})

test("setup holds the Git lock across all installer writes", t => {
  const root = project(t)
  const admin = join(root, ".git")
  withChecksSetup(root, () => {
    assert.throws(() => execFileSync("flock", ["-x", "-n", admin, "true"]), { status: 1 })
  })
  execFileSync("flock", ["-x", "-n", admin, "true"])
})

test("setup resumes an interrupted first install with the bundled launcher and partial defaults", async t => {
  const root = project(t)
  mkdirSync(join(root, ".opencode"))
  writeFileSync(join(root, ".opencode/check.sh"), readFileSync(new URL("../../src/checks/check.sh", import.meta.url)), {
    mode: 0o755,
  })
  mkdirSync(join(root, ".muagba/defaults/checks"), { recursive: true })
  writeFileSync(
    join(root, ".muagba/defaults/checks/config.yaml"),
    readFileSync(new URL("../../src/checks/defaults/config.yaml", import.meta.url)),
  )
  const { content } = await configurationSetupTool(root, orchestrationDefinitions, withChecksSetup).execute()
  assert.equal(JSON.parse(content).schemaVersions["checks/config.yaml"], 1)
  assert.ok(existsSync(join(root, ".opencode/plugin-root")))
})

test("interruption before publishing the entry point leaves no partial check.sh", async t => {
  const root = project(t)
  const source = `
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    import { withChecksSetup } from "./src/checks/setup.ts"
    import { configurationSetupTool } from "./src/configuration/setup.ts"
    const link = fs.linkSync
    fs.linkSync = (draft, target) => {
      if (target.endsWith("/check.sh")) process.exit(83)
      link(draft, target)
    }
    syncBuiltinESMExports()
    await configurationSetupTool(process.argv[1], undefined, withChecksSetup).execute()
  `
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", source, root]), { status: 83 })
  assert.ok(!existsSync(join(root, ".opencode/check.sh")))
  const { content } = await configurationSetupTool(root, orchestrationDefinitions, withChecksSetup).execute()
  assert.equal(JSON.parse(content).schemaVersions["checks/config.yaml"], 1)
  assert.ok(statSync(join(root, ".opencode/check.sh")).mode & 0o100)
})

test("normal setup preserves a previous manifest or a previous check script", async t => {
  const root = project(t)
  const original = await configurationSetupTool(root).execute()
  assert.deepEqual(await configurationSetupTool(root, orchestrationDefinitions, withChecksSetup).execute(), original)
  assert.ok(!existsSync(join(root, ".opencode/check.sh")))
  assert.ok(!existsSync(join(root, ".muagba/checks")))

  const legacy = project(t)
  mkdirSync(join(legacy, ".opencode"))
  const check = join(legacy, ".opencode/check.sh")
  writeFileSync(check, "#!/usr/bin/env bash\nprintf 'legacy:%s\\n' \"$1\"\n", { mode: 0o755 })
  const { content } = await configurationSetupTool(legacy, orchestrationDefinitions, withChecksSetup).execute()
  assert.ok(!Object.keys(JSON.parse(content).schemaVersions).some(key => key.startsWith("checks/")))
  assert.equal(execFileSync(check, ["--ready"], { encoding: "utf8" }), "legacy:--ready\n")
})
