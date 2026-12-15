import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { projectTaskProgress, readTaskProgress } from "../../src/task-progress.ts"

const root = mkdtempSync(join(tmpdir(), "muagba-progress-"))
const step = (id, status, role = "implementer", parent) => ({
  id, parent, attempts: [{ status, route: { agent: role } }],
})
const run = (task, steps, extra = {}) => ({ task, assignment: "A", run: "R", coordinator: "boss", steps, ...extra })
const usage = (id, owner, stepID, input) => ({
  id, task: owner.task, assignment: owner.assignment, run: owner.run, step: stepID,
  input, output: 4, reasoning: 3, read: 2, write: 1,
})

try {
  assert.equal(projectTaskProgress(root, "", "boss", [], []), null)
  mkdirSync(join(root, "specs", "001-first"), { recursive: true })
  mkdirSync(join(root, "specs", "002-other"), { recursive: true })
  writeFileSync(join(root, "specs", "001-first", "tasks.md"), [
    "# Plan", "- [X] T001 [P] Git storage → proof",
    "- [ ] T002 PostgreSQL", "- [ ] T003 Markdown", "- [ ] T004 API", "- [ ] T005 UI",
    "- [ ] T006 Documentation",
  ].join("\n"))
  writeFileSync(join(root, "specs", "002-other", "tasks.md"), "- [ ] T002 Unrelated\n")

  const active = run("001-T002", [step("fix", "running", "implementer-deep")])
  const previous = run("001-T002", [step("fix", "failed")], { run: "old", closed: true })
  const review = run("001", [
    step("T003", "accepted"),
    step("verify", "checking", "reviewer", "T003"),
    step("T004", "blocked"),
    step("T005", "accepted"),
  ], { coordinator: "other" })
  const closed = run("001-T006", [step("fix", "running")], { closed: true })
  const foreign = run("002-T002", [step("fix", "accepted")], { coordinator: "other" })
  const call = usage("unique", active, "fix", 10)
  const progress = projectTaskProgress(root, "feature/002-other", "boss",
    [active, previous, review, closed, foreign], [
      call, call, usage("previous", previous, "fix", 20),
      usage("choice", active, "orchestration", 3), usage("review", review, "verify", 2),
      usage("unrelated", foreign, "fix", 100),
    ])
  assert.equal(progress.feature, "001")
  assert.deepEqual(progress.tasks, [
    { id: "T001", title: "Git storage", status: "done", roles: [], tokens: null },
    { id: "T002", title: "PostgreSQL", status: "running", roles: ["implementer-deep"], tokens: 63 },
    { id: "T003", title: "Markdown", status: "checking", roles: ["implementer", "reviewer"], tokens: 12 },
    { id: "T004", title: "API", status: "blocked", roles: ["implementer"], tokens: null },
    { id: "T005", title: "UI", status: "accepted", roles: ["implementer"], tokens: null },
    { id: "T006", title: "Documentation", status: "pending", roles: ["implementer"], tokens: null },
  ])
  assert.equal(projectTaskProgress(root, "feature/002-other", "other", [], []).feature, "002")
  assert.equal(projectTaskProgress(root, "main", "unknown", [foreign], []), null)
  assert.equal(projectTaskProgress(root, "main", "boss", [active], [], "002").feature, "002")
  assert.equal(projectTaskProgress(root, "main", "boss", [active], [], "003"), null)
  const logs = join(root, ".opencode", "logs")
  mkdirSync(logs, { recursive: true })
  writeFileSync(join(logs, "execution.json"), JSON.stringify({runs: [
    run("manual", [{...step("build", "running"), title: "Build"}]),
  ]}))
  assert.equal(readTaskProgress(root, "boss").tasks[0].title, "Build")
  assert.equal(readTaskProgress(root, "other"), null)
} finally {
  rmSync(root, { recursive: true, force: true })
}
