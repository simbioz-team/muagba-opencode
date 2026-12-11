// Проверка ночных запретов (src/night.ts): правило из base.json и настроек
// проекта срабатывает на shell-команду, а ask-эффект в ночи перебивается.
// Запуск: node scripts/tests/night.test.mjs
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { nightDenied, ruleMatches } from "../../src/night.ts"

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

// Битый файл не роняет проверку, а второй файл продолжает действовать.
const broken = join(dir, "broken.json")
writeFileSync(broken, "{not json")
assert.equal(nightDenied(["gh release create v1"], "shell", [broken, base]), "gh release *")

rmSync(dir, { recursive: true, force: true })
console.log("night: запреты разобраны")
