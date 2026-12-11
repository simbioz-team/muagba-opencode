// Имена веток и деревьев из одного источника (src/branches.ts): правило
// проекта — `feature/<ключ>` → дерево `feature-<ключ>`, а неверное имя
// отклоняется ДО создания дерева. Запуск: node scripts/tests/branch.test.mjs
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  BranchRulesError,
  consistencyErrors,
  loadRules,
  matchBranch,
  matchWorktree,
  planDispatch,
  validateRules,
  worktreePatterns,
} from "../../src/branches.ts"

const pluginRoot = fileURLToPath(new URL("../..", import.meta.url))
const project = mkdtempSync(join(tmpdir(), "muagba-branch-"))
mkdirSync(join(project, ".opencode"), { recursive: true })
writeFileSync(
  join(project, ".opencode", "branch-rules.json"),
  JSON.stringify({
    protected: ["main", "develop"],
    branches: { feature: "feature/<key>", short: "fix/<key>", release: "release-<version>" },
    key: "[A-Za-z0-9][A-Za-z0-9._-]*",
    worktrees: {
      agent: ["agent-*", "muagba-*"],
      task: ["feature-*", "fix-*"],
      legacy: [".claude/worktrees/*"],
    },
  }),
)

const loaded = loadRules(project, pluginRoot)
assert.equal(loaded.fromProject, true, "проектный файл должен быть источником")
const { rules } = loaded

// Ветки: шаблон задачи, короткая, релиз, защищённые — проходят; остальное нет.
for (const good of ["feature/001-max", "fix/T-1507", "release-1.2.3", "main", "develop"]) {
  assert.equal(matchBranch(rules, good).ok, true, `ветка ${good} должна проходить`)
}
for (const bad of ["wip/001", "feature/", "release-x", "feature/a b", "feature/a/b"]) {
  assert.equal(matchBranch(rules, bad).ok, false, `ветка ${bad} не должна проходить`)
}

// Деревья: агентские, задачи, старый каталог.
assert.equal(matchWorktree(rules, "feature-001-max").group, "task")
assert.equal(matchWorktree(rules, "fix-T-1507").group, "task")
assert.equal(matchWorktree(rules, "agent-reviewer").group, "agent")
assert.equal(matchWorktree(rules, "muagba-implementer-42").group, "agent")
assert.equal(matchWorktree(rules, ".claude/worktrees/old").group, "legacy")
assert.equal(matchWorktree(rules, "random-tree").ok, false)
assert.deepEqual(worktreePatterns(rules), [
  "agent-*", "muagba-*", "feature-*", "fix-*", ".claude/worktrees/*",
])
assert.deepEqual(consistencyErrors(rules), [])

// План запуска: feature даёт ветку и дерево по правилам.
const plan = planDispatch({ feature: "T-1507", agent: "implementer", projectDir: project, pluginRoot })
assert.equal(plan.branch, "feature/T-1507")
assert.equal(plan.worktree, "feature-T-1507")

const forBranch = planDispatch({ branch: "fix/T-9", agent: "implementer", projectDir: project, pluginRoot })
assert.equal(forBranch.branch, "fix/T-9")
assert.equal(forBranch.worktree, "fix-T-9")

// Без фичи — прежнее агентское дерево, и оно тоже по правилам.
const agentTree = planDispatch({ agent: "implementer", now: 42, projectDir: project, pluginRoot })
assert.equal(agentTree.branch, undefined)
assert.equal(agentTree.worktree, "muagba-implementer-42")

// Неверное имя — ошибка до создания дерева, а не молчаливое переименование.
assert.throws(
  () => planDispatch({ feature: "плохое имя", agent: "implementer", projectDir: project, pluginRoot }),
  BranchRulesError,
  "feature не по key обязан отклониться",
)
assert.throws(
  () => planDispatch({ branch: "wip/1", agent: "implementer", projectDir: project, pluginRoot }),
  BranchRulesError,
  "ветка не по шаблону обязана отклониться",
)
assert.throws(
  () => planDispatch({ branch: "main", agent: "implementer", projectDir: project, pluginRoot }),
  BranchRulesError,
  "дерево на защищённой ветке обязано отклониться",
)

// Нет проектного файла — дефолт каркаса; он тоже проходит схему.
const empty = mkdtempSync(join(tmpdir(), "muagba-branch-empty-"))
const fallback = loadRules(empty, pluginRoot)
assert.equal(fallback.fromProject, false)
assert.equal(matchBranch(fallback.rules, "feature/1").ok, true)

// Битые правила отвергаются, а не принимаются молча.
const broken = validateRules({ protected: [], branches: {}, key: "[", worktrees: {} })
assert.ok(broken.errors.length >= 3, broken.errors)
mkdirSync(join(empty, ".opencode"), { recursive: true })
writeFileSync(join(empty, ".opencode", "branch-rules.json"), JSON.stringify({ branches: {} }))
assert.throws(() => loadRules(empty, pluginRoot), BranchRulesError)

rmSync(project, { recursive: true, force: true })
rmSync(empty, { recursive: true, force: true })
console.log("branch: ветки и деревья по единому источнику правил")
