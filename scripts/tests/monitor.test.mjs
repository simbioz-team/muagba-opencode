import test from "node:test"
import assert from "node:assert/strict"
import { metrics, breakdown } from "../../src/progress/metrics.ts"
import { monitorRows } from "../../src/progress/monitor.ts"
import { tree, navigate } from "../../src/progress/navigation.ts"
import { collectMonitor } from "../../src/progress/source.ts"
import { displayedChecks } from "../../src/gate.ts"
import { cardFrom } from "../../src/progress/narta.ts"

const taskID = "00000000-0000-4000-8000-000000000001"
const stepID = "00000000-0000-4000-8000-000000000002"
const model = { providerID: "p", id: "astra", variant: "high" }
const owner = { id: "coordinator", projectID: "p", agent: "build", model, time: { created: 0, updated: 500, busy: 20 } }
const worker = { ...owner, id: "worker", agent: "implementer", parentID: owner.id }
const first = { id: "a", sessionID: worker.id, role: worker.agent, model: "p/astra#high",
  source: "assistant", contextWindow: 200, at: 1100, started: 100, input: 20, read: 70, write: 10, output: 5, cost: .5 }
const second = { ...first, id: "b", at: 1600, started: 600, read: 0, write: 0, input: 40,
  cost: null, estimatedUSD: .25, attempt: 2, model: "p/astra#low" }
const base = { owner, children: [worker], calls: [first], runs: [], cards: [], progress: null, now: 2000 }
const rowsOf = partial => monitorRows({ ...base, ...partial })
const view = { expanded: new Map() }

test("weighted cache, distinct model variants, recorded/estimated prices and overlapping calls", () => {
  const m = metrics([first, second])
  assert.equal(m.cache, "50%")
  assert.equal(m.tokens, 150)
  assert.equal(m.cost, "~$0.75")
  assert.equal(m.retry, "~$0.25")
  assert.equal(m.duration, 2000)
  assert.equal(m.elapsed, 1500)
  assert.equal(m.peak, 2)
  assert.equal(breakdown([first, second]).length, 2)
  assert.equal(metrics([]).cost, "—")
  assert.equal(metrics([{ ...first, cost: 0, missingTokens: true }]).cache, "—")
  assert.equal(metrics([first, { ...second, estimatedUSD: null }]).cost, "$0.50+")
})

test("8 and 15 agents remain accessible at 36/52 columns, including repeated roles", () => {
  for (const n of [8, 15]) {
    const children = Array.from({ length: n - 1 }, (_, i) => ({ ...worker, id: `worker-${i}` }))
    const rows = rowsOf({ children, calls: children.map(c => ({ ...first, id: c.id, sessionID: c.id })) })
    const agents = rows.filter(r => r.parent === "agents" && r.id.startsWith("agent:"))
    assert.equal(agents.length, n)
    assert.equal(new Set(agents.map(r => r.text)).size, n)
    assert.ok(agents.every(r => r.text.length <= 32 && r.wide.length <= 48))
    assert.match(agents[1].text, /~50%\s+70%/)
    const next = navigate(rows, view, "enter", agents[1].id)
    assert.ok(tree(rows, next).visible.has(agents.at(-1).id))
    assert.ok(!tree(rows, next).open.has(agents.at(-1).id))
  }
})

test("scope, deduplication, compaction, idle history and model switches", () => {
  const calls = [first, first, { ...second, sessionID: "foreign" }]
  const children = [worker, { ...worker, id: "foreign", projectID: "elsewhere" }]
  const rows = rowsOf({ calls, children })
  assert.equal(rows.some(r => r.id.includes("foreign")), false)
  assert.match(rows.find(r => r.id === "session").text, /\$0\.50/)
  for (const input of [
    { calls: [first, { ...second, source: "compaction" }] },
    { children: [{ ...worker, model: { ...model, id: "other" } }] },
  ]) assert.doesNotMatch(rowsOf(input).find(r => r.id === "agent:worker").text, /~/)
  const idle = rowsOf({ children: [{ ...worker, time: { ...worker.time, idle: 42 } }] })
  assert.equal(idle.find(r => r.id === "agent:worker").parent, "history")
})

test("only explicit step UUID links the run, repeated checks are evidence, not inferred successes", () => {
  const card = cardFrom({ fields: { id: taskID, key: "T-1", title: "Test" }, status_category: "in_progress",
    progress: { done: 0, total: 1 }, steps: [{ id: stepID, position: 1, title: "API", state: "in_progress" }] }, 100)
  const run = { task: "T-1", assignment: "A", run: "r", coordinator: owner.id,
    narta: { taskID, stepID }, steps: [{ id: "code", title: "Code", attempts: [{
      number: 2, sessionID: worker.id, route: { agent: worker.agent }, status: "blocked", started: 100,
      gate: "block", reason: "reconciliation-required", checks: [
        { check: "lint", outcome: "passed", duration_ms: 20, reused: true },
        { check: "unit", outcome: "failed", duration_ms: 50 },
      ],
    }] }] }
  const data = { cards: [{ id: taskID, card }], runs: [run] }
  const rows = rowsOf(data)
  assert.match(rows.find(r => r.id === "attention").text, /сверка/)
  const task = `task:${taskID}`, step = `${task}:${stepID}`
  const opened = navigate(rows, view, "enter", task)
  assert.equal(tree(rows, opened).visible.has(step), true)
  assert.equal(tree(rows, navigate(rows, opened, "enter")).visible.has(step), false)
  assert.equal(rows.find(r => r.text === "A · r").parent, step)
  assert.match(rows.find(r => r.text === "✓ lint").note, /Из отчёта/)
  assert.match(rows.find(r => r.text === "× unit").note, /50 мс/)
  assert.equal(tree(rowsOf({ ...data, warnings: ["late"] }), opened).cursor, task)
  const local = rowsOf({ ...data, runs: [{ ...run, narta: undefined }] })
  assert.ok(local.find(r => r.text === "A · r").parent.startsWith("local:"))
  assert.equal(displayedChecks("MUAGBA_CHECKS not-json"), undefined)
  assert.equal(displayedChecks('MUAGBA_CHECKS [{"check":"x","outcome":"passed"}]'), undefined)
  assert.deepEqual(displayedChecks('MUAGBA_CHECKS [{"check":"x","outcome":"passed","duration_ms":0,"reason":"private"}]'),
    [{ check: "x", outcome: "passed", duration_ms: 0, reused: false }])
})

test("paginated session lookup, unknown ledger and isolated foreign sessions", async () => {
  let requested
  const rows = await collectMonitor(owner, { runs: [], usage: [first] }, [], null, process.cwd(),
    async query => query.cursor ? { data: [worker], cursor: {} } :
      { data: [{ ...worker, id: "other", parentID: "foreign" }], cursor: { next: "p2" } },
    async ids => { requested = ids; throw Error("offline") })
  assert.deepEqual(requested, [owner.id, worker.id])
  assert.ok(rows.some(r => r.id === "attention"))
  assert.ok(rows.some(r => r.id === "agent:worker"))
  assert.equal(rows.some(r => r.id === "agent:other"), false)
})

test("archived attempt retains its usage; a child sees only its own attempt and gate history", () => {
  const attempt = { number: 1, sessionID: worker.id, route: { agent: worker.agent }, status: "running",
    started: 100, previousGates: [{ gate: "pass", head: "abc123",
      checks: [{ check: "lint", outcome: "passed", duration_ms: 60 }] }] }
  const run = { task: "T-1", assignment: "A", run: "r", coordinator: owner.id, narta: { taskID, stepID },
    steps: [{ id: "code", title: "Code", attempts: [attempt, { ...attempt, number: 2, sessionID: "other" }] }] }
  const data = { cards: [{ id: taskID, stale: true }], runs: [run], children: [],
    calls: [{ ...first, task: run.task, assignment: run.assignment, run: run.run, step: "code", attempt: 1 }] }
  assert.match(rowsOf(data).find(r => r.id === "session").text, /\$0.50/)
  const rows = rowsOf({ ...data, owner: worker })
  assert.equal(rows.filter(r => r.text === "✓ lint").length, 1)
  assert.match(rows.find(r => r.text.startsWith("Чекпоинт 2")).text, /нет результата/)
  assert.equal(rows.find(r => r.text === "✓ lint").parent, rows.find(r => r.note === "abc123").id)
  assert.ok(rows.some(r => r.text.includes("нет снимка Narta")))
})
