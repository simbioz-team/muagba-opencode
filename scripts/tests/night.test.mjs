// Проверка ночных запретов (src/night.ts): правило из base.json и настроек
// проекта срабатывает на shell-команду, а ask-эффект в ночи перебивается.
// Запуск: node scripts/tests/night.test.mjs
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as night from "../../src/night.ts"
const { nightDenied, ruleMatches, nightAllowed } = night

const dir = mkdtempSync(join(tmpdir(), "muagba-night-"))
const base = join(dir, "base.json")
const project = join(dir, "settings.json")
const files = [base, project]

writeFileSync(base, JSON.stringify({
  permissions: { deny: ["git push --force*", "git tag *", "gh release *"] },
}))
writeFileSync(project, JSON.stringify({
  permissions: { deny: ["Bash(git push * main*)"] },
}))

const cases = [
  // [описание, action, resources, ожидаемое правило]
  ["чужая команда не запрещена", "shell", ["git status"], null],
  ["базовое правило ловит тег", "shell", ["git tag v1"], "git tag *"],
  ["force-push ловится", "shell", ["git push --force origin dev"], "git push --force*"],
  ["правило из проекта в форме Claude", "shell", ["git push origin main"], "git push * main*"],
  ["шаблон не читается как регулярка", "shell", ["gitag v1"], null],
  ["read-действия ночной матчер не трогает", "read", ["git tag v1"], null],
]

for (const [what, action, resources, expected] of cases) {
  const got = nightDenied(resources, action, files)
  assert.equal(got, expected, `${what}: получено ${JSON.stringify(got)}`)
}

assert.equal(ruleMatches("git tag *", "git tag v1"), true)
// Без аргумента `git tag` только перечисляет теги — шаблону не соответствует.
assert.equal(ruleMatches("git tag *", "git tag"), false)
assert.equal(ruleMatches("git tag *", "gitag v1"), false)
assert.equal(ruleMatches("git status", "echo git status"), false)
assert.equal(nightDenied(["git status", "git tag v1"], "shell", files), "git tag *")
assert.equal(nightDenied(["git status && git tag v1"], "shell", files), "git tag *")

// Битый файл не роняет проверку, а второй файл продолжает действовать.
const broken = join(dir, "broken.json")
writeFileSync(broken, "{not json")
assert.equal(nightDenied(["gh release create v1"], "shell", [broken, base]), "gh release *")
assert.ok(nightDenied(["git status"], "shell", [base, broken]))
assert.equal(nightDenied(["git status"], "shell", [base, join(dir, "absent")]), null)

const approved = join(dir, "approved file.json")
const date = new Date().toLocaleDateString("sv-SE")
const approval = {
  date, tasks: ["T001"], role: "implementer", allow_rules: ["git push"],
  allow_commands: ["Bash(git status)", "git diff", { action: "skill", resource: "audit", role: "reviewer" }],
}
const save = data => writeFileSync(approved, JSON.stringify(data))
const shell = (...resources) => nightAllowed("shell", resources, approved, "implementer")
delete process.env.MUAGBA_NIGHT_APPROVED
delete process.env.MUAGBA_NIGHT_SHA256
save(approval)
assert.equal(shell("git status", "git diff"), true)
assert.equal(shell("git status && git diff"), true)
assert.equal(shell("git status", "git push"), false)
assert.equal(shell(), false)
for (const input of ["", "echo git status", "git status -s", "git status && git push",
  "git diff; git push", "git status\nid", "git status > file", "git status $(id)", "audit"]) {
  assert.equal(shell(input), false, input)
}
assert.equal(nightAllowed("read", ["git status"], approved, "implementer"), false)
assert.equal(nightAllowed("shell", ["git status"], approved), false)
assert.equal(nightAllowed("shell", ["git status"], approved, "reviewer"), false)
assert.equal(nightAllowed("skill", ["audit"], approved, "reviewer"), true)
assert.equal(nightAllowed("skill", ["audit"], approved, "implementer"), false)
for (const invalid of [{ date: "2000-01-01" }, { role: "*" }, { role: undefined },
  { allow_commands: ["*"] }, { allow_commands: ["git *"] }, { allow_commands: "git status" },
  { allow_commands: ["git status", null] }, { allow_commands: ["Bash(git status; id)"] }]) {
  save({ ...approval, ...invalid })
  assert.equal(shell("git status"), false)
}
save(approval)
process.env.MUAGBA_NIGHT_APPROVED = broken
assert.equal(shell("git status"), false)
process.env.MUAGBA_NIGHT_APPROVED = approved
assert.equal(nightAllowed("shell", ["git status"], broken, "implementer"), true)
process.env.MUAGBA_NIGHT_SHA256 = "stale"
assert.equal(shell("git status"), false)

const home = join(dir, ".opencode")
mkdirSync(home)
const launcher = join(home, "opencode-night")
copyFileSync(new URL("../../template/.opencode/opencode-night", import.meta.url), launcher)
writeFileSync(join(dir, "opencode"), `#!/bin/bash
printf '%s\\n' "$MUAGBA_MODE" "$MUAGBA_NIGHT_APPROVED" "$MUAGBA_NIGHT_SHA256" "$@"
`, { mode: 0o755 })
const launch = (...args) => spawnSync("bash", [launcher, ...args], {
  cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, XDG_CONFIG_HOME: home },
})
const marker = join(home, "opencode/muagba-night/closed")
mkdirSync(marker, { recursive: true })
writeFileSync(join(marker, "ses_1.json"), "{}")
for (const args of [["--approved", broken], ["--approved", "missing"], ["--approved"],
  ["--approved", approved, "--auto"], ["--approved", approved, "--server", "other"]]) {
  const result = launch("--session", "ses_1", ...args)
  assert.notEqual(result.status, 0)
  assert.equal(result.stdout, "")
  assert.equal(existsSync(join(marker, "ses_1.json")), true)
}
const result = launch("--session", "ses_1", "--approved", "approved file.json")
assert.equal(result.status, 0, result.stderr)
const [mode, file, digest, ...argv] = result.stdout.trim().split("\n")
assert.equal(mode, "night")
assert.equal(file, approved)
assert.deepEqual(argv.slice(0, 4), ["--standalone", "run", "--session", "ses_1"])
assert.equal(argv.length, 5)
assert.ok(argv[4].length > 0)
assert.equal(existsSync(join(marker, "ses_1.json")), false)
process.env.MUAGBA_NIGHT_SHA256 = digest
assert.equal(shell("git status"), true)
save({ ...approval, allow_commands: ["git push"] })
assert.equal(shell("git push"), false)

rmSync(dir, { recursive: true, force: true })
console.log("night: запреты разобраны")
