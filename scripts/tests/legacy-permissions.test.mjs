import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { readers, writers, roleRules, needsApproval } from "../../src/permissions.ts"
import { isRoutineShell } from "../../src/routine-shell.ts"

const empty = { version: 1, profiles: [] }

test("V1: полный порядок правил до переноса в YAML, включая повторы и git -C", () => {
  const read = ["architect", "researcher", "researcher-light", "reviewer", "reviewer-deep", "acceptance"]
  const write = ["implementer", "implementer-light", "implementer-deep"]
  assert.deepEqual([...readers], read)
  assert.deepEqual([...writers], ["build", ...write])
  // Снимки JSON из исходной реализации для фиксированного корня /repo.
  for (const [roles, digest] of [
    [read, "ad901f4ba900bfeef2a7cb323d704069772d2b9fde86fccc3bbdc0c0dd585c93"],
    [write, "1ae514402b7299789b7b977f8d3bc42510f5882a6f1c107759d89b7ce93e6915"],
    [["build"], "5d836f796de2803c039b92f09d95b1b9416c5a348d1e9e742ad0b78db0edd066"],
    [["unknown"], "de808161e4c363431b3f1c5fd98a562b27f7d02d841d8bd394eeecd9bb1fa1c0"],
  ]) {
    for (const role of roles) {
      const rules = roleRules(empty, role, "/repo")
      assert.equal(createHash("sha256").update(JSON.stringify(rules)).digest("hex"), digest, role)
    }
  }
})

test("V1: профиль сохраняет границы прав и завершающий запрет редактирования", () => {
  const profile = {
    roles: ["build", "implementer", "reviewer"], docker: ["logs", "exec"], chmod: true,
    checks: ["./.opencode/check.sh"], checkArgs: true, ownerShell: ["make *"],
  }
  for (const role of profile.roles) {
    const rules = roleRules({ version: 1, profiles: [profile] }, role, "/repo")
    const allows = cmd => rules.some(r => r.action === "shell" && r.effect === "allow" && r.resource === cmd)
    assert.equal(allows("docker logs *"), true)
    assert.equal(allows("docker exec *"), role !== "reviewer")
    assert.equal(allows("chmod *"), role !== "reviewer")
    assert.equal(allows("make *"), role === "build")
    assert.equal(allows("./.opencode/check.sh *"), true)
    if (role === "reviewer") assert.deepEqual(rules.at(-1), { action: "edit", resource: "*", effect: "deny" })
  }
})

test("V1/V2: общие команды, writable и повторная проверка ночью", () => {
  for (const writable of [false, true]) {
    assert.equal(isRoutineShell("node", writable), true)
    assert.equal(isRoutineShell("gh api --method GET -- repos/a/b/actions/jobs/42", writable), true)
    assert.equal(isRoutineShell("gh api --method POST -- repos/a/b/actions/jobs/42", writable), false)
    assert.equal(isRoutineShell("git pull origin", writable), writable)
  }
  assert.equal(needsApproval(empty, "reviewer", "git pull origin", "/repo", false), true)
  assert.equal(needsApproval(empty, "implementer", "git pull origin", "/repo", false), false)
  assert.equal(needsApproval(empty, "implementer", "git pull origin", "/repo", true), true)
})
