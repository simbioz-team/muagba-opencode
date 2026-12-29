import assert from "node:assert/strict"
import { test } from "node:test"
import { assignmentStore, cardFrom, readerFor } from "../../src/progress/narta.ts"

const a = "00000000-0000-4000-8000-000000002504"
const b = "00000000-0000-4000-8000-000000002506"
const project = "00000000-0000-4000-8000-000000000001"
const first = {
  fields: { id: a, key: "T-2504", title: "Вход", project_id: project, status_id: "active" },
  status_category: "in_progress", progress: { done: 2, total: 4 },
  steps: ["done", "done", "dropped", "in_progress", "in_review"].map((state, i) =>
    ({ position: i + 1, title: `Шаг ${i + 1}`, state })),
}
const second = {
  fields: { id: b, key: "T-2506", title: "CLI", project_id: project },
  status_category: "done", progress: { done: 0, total: 0 }, steps: [],
}
function event(sessionID, tool, data) {
  return { sessionID, tool, status: "completed", info: { options: { namespace: "narta-agent" } },
    result: { output: { data } } }
}
const run = { task: "T-2506", narta: { taskID: a }, coordinator: "boss",
  steps: [{attempts: [{ sessionID: "one" }, { sessionID: "two" }]}] }

test("one response: exclude dropped steps, preserve positions, distinguish missing from 0/0", () => {
  const task = cardFrom(first, 1)
  assert.deepEqual(task.steps.map(s => s.position), [1, 2, 4, 5])
  assert.deepEqual([task.done, task.total], [2, 4])
  assert.equal(cardFrom(second, 2).total, 0)
  assert.equal(cardFrom({ ...first, progress: second.progress }, 3), undefined)
  assert.equal(cardFrom({ ...second, steps: undefined }, 4), undefined)
})

test("explicit assignments only; preserve delegation, isolate unrelated work and sessions", async () => {
  const store = assignmentStore()
  store.observe(event("boss", "get_task", first))
  store.observe(event("boss", "get_task", second))
  store.observe(event("another", "take_task", second.fields))
  store.observe(event("third", "take_task", second.fields))
  assert.deepEqual(await store.snapshot("boss", [{ ...run, narta: undefined }]), [])
  for (const id of ["boss", "one", "two"]) {
    const list = await store.snapshot(id, [run, run])
    assert.deepEqual(list.map(t => t.id), [a])
  }
  assert.deepEqual((await store.snapshot("third", [run])).map(t => t.id), [b])
  assert.deepEqual(await store.snapshot("unrelated", [run], ["T-2506"]), [])
  const list = await store.snapshot("boss", [run], ["T-2506", "T-2504"])
  assert.equal(list.length, 2)
  assert.equal(list.filter(t => t.card.status === "done").length, 1)
  assert.deepEqual(list.find(t => t.id === b).card.steps, [])
})

test("successful take binds UUID; partial response cannot substitute local steps; update and restore", async () => {
  let time = 0
  const store = assignmentStore(undefined, () => time)
  const take = event("boss", "take_task", { ...first.fields, status_category: "in_progress" })
  store.observe({ ...take, status: "error" })
  store.observe({ ...take, info: { options: { namespace: "other" } } })
  assert.deepEqual(await store.snapshot("boss", []), [])
  store.observe(take)
  assert.deepEqual(await store.snapshot("boss", []), [{ id: a, key: "T-2504", stale: true }])
  store.observe(event("boss", "session_brief", { task: first }))
  const current = async () => (await store.snapshot("boss", []))[0]
  assert.equal((await current()).card.done, 2)
  const steps = first.steps.map(s => s.state === "in_progress" ? { ...s, state: "done" } : s)
  store.observe(event("boss", "update_task", { ...first.fields, steps, progress: { done: 3, total: 4 } }))
  assert.equal((await current()).card.done, 3)
  store.observe({ ...event("boss", "get_task", null), status: "error", input: { task_id: a } })
  assert.equal((await current()).stale, true)
  time = 5
  store.observe(event("boss", "get_task", first))
  assert.equal((await current()).stale, false)
  time = 30_005
  assert.equal((await current()).stale, true)
  assert.equal((await current()).card.at, 5)
})

test("refresh is shared; slow response cannot replace newer observed steps; outages retain the snapshot", async () => {
  let time = 0, calls = 0, finish
  const store = assignmentStore(async () => {
    if (++calls > 1) throw new Error("offline")
    return new Promise(resolve => { finish = resolve })
  }, () => time)
  const requests = ["boss", "one"].map(id => store.snapshot(id, [run]))
  store.observe(event("boss", "get_task", first))
  finish({ ...first, fields: { ...first.fields, title: "Old" } })
  for (const [item] of await Promise.all(requests)) assert.equal(item.card.title, "Вход")
  assert.equal(calls, 1)
  time = 11_000
  const [item] = await store.snapshot("boss", [run])
  assert.equal(item.stale, true)
  assert.equal(item.card.done, 2)
  assert.equal(calls, 2)
})

test("optional reader only issues GET against configured project, never follows redirects", async t => {
  const env = { MUAGBA_PROGRESS_ROOT: "/local", MUAGBA_PROGRESS_URL: "https://example.invalid",
    MUAGBA_PROGRESS_TOKEN: "test", MUAGBA_PROGRESS_PROJECT: project }
  assert.equal(readerFor("/other", env), undefined)
  assert.equal(readerFor("/local", { ...env, MUAGBA_PROGRESS_URL: "http://example.invalid" }), undefined)
  const get = readerFor("/local", env)
  const fetch = t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url.href, `https://example.invalid/v1/tasks/${a}`)
    assert.equal(opts.method, "GET")
    assert.equal(opts.redirect, "error")
    return Response.json({ data: first })
  })
  assert.equal(await get("../other"), undefined)
  assert.deepEqual(await get(a), first)
  assert.equal(await readerFor("/local", { ...env, MUAGBA_PROGRESS_PROJECT: b })(a), undefined)
  assert.equal(fetch.mock.callCount(), 2)
})

test("local counters stay separate, deduplicate calls and omit other workers for a child", async () => {
  const store = assignmentStore()
  const row = { id: "call", task: run.task, sessionID: "one", input: 5, output: 1, reasoning: 0, read: 3, write: 0 }
  const usage = [row, row, { ...row, id: "other", sessionID: "two" }]
  const [parent] = await store.snapshot("boss", [run], [], usage)
  assert.deepEqual(parent.local, { attempts: 2, tokens: 18 })
  assert.equal(parent.card, undefined)
  const [child] = await store.snapshot("one", [run], [], usage)
  assert.deepEqual(child.local, { attempts: 1, tokens: 9 })
})
