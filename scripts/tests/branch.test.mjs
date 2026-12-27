// Имена веток и деревьев из одного источника (src/branches.ts): правило
// проекта — `feature/<ключ>` → дерево `feature-<ключ>`, а неверное имя
// отклоняется ДО создания дерева. Запуск: node scripts/tests/branch.test.mjs
import assert from "node:assert/strict"
import Ajv from "ajv"
import {execFileSync} from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  BranchRulesError,
  consistencyErrors,
  isDeliveryTask,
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
const renamed = structuredClone(rules)
renamed.branches.feature = "topic/<key>"
renamed.worktrees.task.push("topic-*")
writeFileSync(loaded.path, JSON.stringify(renamed))
const topic = feature => planDispatch({feature,agent:"implementer",projectDir:project,pluginRoot})
assert.equal(topic("topic/demo").branch,"topic/demo")
assert.throws(()=>topic("feature/demo"),BranchRulesError)
const empty = mkdtempSync(join(tmpdir(), "muagba-branch-empty-"))
const fallback = loadRules(empty, pluginRoot)
assert.equal(fallback.fromProject, false)
assert.equal(matchBranch(fallback.rules, "feature/1").ok, true)
writeFileSync(join(project, ".opencode", "branch-rules.json"), JSON.stringify(fallback.rules))
const git = (...args) => execFileSync("git",args,{cwd:project,encoding:"utf8"}).trim()
git("init","-q","-b","develop")
git("-c","user.name=test","-c","user.email=t@example.org","commit","-qm","base","--allow-empty")
git("switch","-qc","feature/demo")
git("-c","user.name=test","-c","user.email=t@example.org","commit","-qm","receiver","--allow-empty")
const dispatch = branch => planDispatch({branch, agent:"implementer", projectDir:project, pluginRoot})
assert.equal(dispatch("task/feature/demo/t010").base, git("rev-parse","HEAD"))
assert.equal(dispatch("fix/auth").base, git("rev-parse","develop"))
for (const name of ["task/fix/demo/t010","task/feature/other/t010","task/feature/demo/T010","task/feature/demo/t0","feature/Bad"]) {
  assert.throws(() => dispatch(name), BranchRulesError)
}

const decorated = structuredClone(fallback.rules)
decorated.branches.taskFeature = "task/feature/<key>/unit-<task>-local"
writeFileSync(join(project, ".opencode/branch-rules.json"), JSON.stringify(decorated))
assert.equal(dispatch("task/feature/demo/unit-t010-local").base, git("rev-parse","HEAD"))
assert.throws(() => dispatch("task/feature/other/unit-t010-local"), BranchRulesError)
assert.throws(() => dispatch("task/feature/demo/unit-t010"), BranchRulesError)

const customRoot = join(empty, "plugin")
mkdirSync(join(customRoot, "scripts"), { recursive: true })
mkdirSync(join(customRoot, "template/.opencode"), { recursive: true })
copyFileSync(join(pluginRoot, "scripts/branch_rules.py"), join(customRoot, "scripts/branch_rules.py"))
copyFileSync(join(pluginRoot, "scripts/git-publication.schema.json"), join(customRoot, "scripts/git-publication.schema.json"))
const publication = JSON.parse(readFileSync(join(pluginRoot, "scripts/git-publication.json"), "utf8"))
const schema = JSON.parse(readFileSync(join(pluginRoot, "scripts/git-publication.schema.json"), "utf8"))
const validatePublication = new Ajv().compile(schema)
assert.ok(validatePublication(publication), JSON.stringify(validatePublication.errors))
for (const [field, rule] of Object.entries(schema.properties)) {
  assert.deepEqual(publication[field], rule.default, field)
}
for (const change of [
  {schemaVersion: 1}, {unknown: true}, {probeFlags: ["--mirror"]}, {probeFlags: ["--force"]},
  {mergeDraft: true}, {mergeStates: ["BLOCKED"]}, {requireKnownRemoteHead: "false"},
  {prePush: {...publication.prePush, branchPrefix: "refs/tags/"}},
  {prePush: {...publication.prePush, otherRefs: "allow"}},
  {taskKinds: []}, {pushEveryTasks: 0}, {effects: {...publication.effects, unverifiedPush: "allow"}},
]) assert.equal(validatePublication({...publication, ...change}), false)
assert.ok(validatePublication({...publication, probeFlags: ["--quiet"]}))
assert.ok(validatePublication({...publication, mergeStates: [], requireKnownRemoteHead: true}))
const custom = structuredClone(fallback.rules)
custom.branches = { receiver: "feature/<key>", local: "local-work/feature/<key>/<task>" }
custom.worktrees.task.push("local-work-*")
for (const path of [project, join(customRoot, "template")]) {
  writeFileSync(join(path, ".opencode/branch-rules.json"), JSON.stringify(custom))
}
const policyFile = join(customRoot, "scripts/git-publication.json")
const policy = {...publication, taskKinds: ["local"], targetKinds: ["receiver"], taskPrefix: "local-work/"}
writeFileSync(policyFile, JSON.stringify(policy))
const customDispatch = branch => planDispatch({branch, agent:"implementer", projectDir:project, pluginRoot:customRoot})
assert.equal(customDispatch("local-work/feature/demo/t010").base, git("rev-parse","HEAD"))
assert.equal(customDispatch("local-work/feature/demo/t010").taskParent, "feature/demo")
assert.equal(customDispatch("feature/demo").taskParent, undefined)
assert.equal(isDeliveryTask(project,"local-work/feature/demo/t010",customRoot),true)
assert.equal(isDeliveryTask(project,"task/feature/demo/t010",customRoot),false)
assert.equal(isDeliveryTask(project,"feature/demo",customRoot),false)
assert.equal(customDispatch("feature/demo").base, git("rev-parse","develop"))
assert.throws(() => customDispatch("local-work/feature/other/t010"), BranchRulesError)
writeFileSync(policyFile, JSON.stringify({...policy, taskKinds: ["typo"]}))
assert.equal(isDeliveryTask(project,"local-work/feature/demo/t010",customRoot),false)
assert.throws(() => customDispatch("local-work/feature/demo/t010"), BranchRulesError)

// Битые правила отвергаются, а не принимаются молча.
const broken = validateRules({ protected: [], branches: {}, key: "[", worktrees: {} })
assert.ok(broken.errors.length >= 3, broken.errors)
mkdirSync(join(empty, ".opencode"), { recursive: true })
writeFileSync(join(empty, ".opencode", "branch-rules.json"), JSON.stringify({ branches: {} }))
assert.throws(() => loadRules(empty, pluginRoot), BranchRulesError)

rmSync(project, { recursive: true, force: true })
rmSync(empty, { recursive: true, force: true })
console.log("branch: ветки и деревья по единому источнику правил")
