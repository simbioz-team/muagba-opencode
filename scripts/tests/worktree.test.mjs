// Имена веток и деревьев (src/worktree.ts): правило проекта — ветка
// `feature/<ключ>`, дерево `.opencode/worktrees/feature-<ключ>`.
// Запуск: node scripts/tests/worktree.test.mjs
import assert from "node:assert/strict"
import { branchName, slug, worktreeName } from "../../src/worktree.ts"

assert.equal(slug("feature/001-max-flesch"), "001-max-flesch")
assert.equal(slug("001 max flesch"), "001-max-flesch")
assert.equal(slug("  T-1507  "), "T-1507")

assert.equal(branchName("001-max-flesch"), "feature/001-max-flesch")
assert.equal(branchName(undefined, "fix/123"), "fix/123")
assert.equal(branchName(undefined, undefined), undefined)

assert.equal(worktreeName("001-max-flesch", undefined, "implementer", 0), "feature-001-max-flesch")
assert.equal(worktreeName(undefined, "feature/001-max-flesch", "implementer", 0), "feature-001-max-flesch")
assert.equal(worktreeName(undefined, "fix/123", "implementer", 0), "fix-123")
assert.equal(worktreeName(undefined, undefined, "implementer", 42), "muagba-implementer-42")

console.log("worktree: имена веток и деревьев по правилу проекта")
