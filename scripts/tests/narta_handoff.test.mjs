import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInThisContext } from "node:vm"

const source = readFileSync(new URL("../../skills/run/narta-handoff.js", import.meta.url), "utf8")
const handoff = runInThisContext(`${source}\nsubmitNartaHandoff`)
const task1 = "2b6f2500-2399-4aea-a0bf-c07bd37a90b9"
const task2 = "a160fd68-8b09-4a2d-b1ef-2aca289c5319"
const request = {
  request_id: "57c80159-7948-49e3-bf34-230f44f10746",
  lease_id: "7b2c5dd0-68c0-421c-bc25-c9c0631cf20e",
  task_id: task1,
  signal: null,
}
const submission = (task_id) => ({
  task_id, idempotency_key: `review-round-1:${task_id}`,
  pull_request: "https://github.com/acme/project/pull/42",
  summary: { done: `Completed ${task_id}`, checked: "Targeted tests passed" },
})

test("sends a shared PR to two explicitly ready tasks, including a task with no steps", async () => {
  const sent = []
  const agent = {
    submit_for_review: async (input) => {
      sent.push(input)
      return { data: { id: input.task_id, status_category: "review", steps: [] } }
    },
  }
  const result = await handoff(agent, [submission(task1), submission(task2)])
  assert.equal(result.complete, true)
  assert.deepEqual(sent, [submission(task1), submission(task2)])
})

test("reports the Narta refusal and does not finish the request", async () => {
  const agent = {
    submit_for_review: async () => { throw new Error("R-GATE-005: supply a branch or PR") },
  }
  const result = await handoff(agent, [submission(task1)], request)
  assert.equal(result.complete, false)
  assert.match(result.results[0].detail, /R-GATE-005: supply a branch or PR/)
  assert.equal(result.sessionDone, undefined)
})

test("pause and stop send neither a task transition nor a done result", async () => {
  for (const signal of ["pause", "stop"]) {
    const result = await handoff({}, [submission(task1)], { ...request, signal })
    assert.deepEqual(result, { complete: false, results: [], signal })
  }
})

test("retries with the same keys after losing task and request responses", async () => {
  const taskWrites = new Map()
  const requestWrites = new Map()
  const agent = {
    submit_for_review: async (input) => {
      if (!taskWrites.has(input.idempotency_key)) {
        taskWrites.set(input.idempotency_key, input)
        throw new Error("Lost task response after commit")
      }
      assert.deepEqual(taskWrites.get(input.idempotency_key), input)
      return { data: { id: input.task_id, status_category: "review" } }
    },
    submit_tool_result: async (input) => {
      if (!requestWrites.has(input.idempotency_key)) {
        requestWrites.set(input.idempotency_key, input)
        throw new Error("Lost request response after commit")
      }
      assert.deepEqual(requestWrites.get(input.idempotency_key), input)
      return { data: { id: request.request_id, state: "done" } }
    },
  }
  const submissions = [submission(task1)]
  assert.equal((await handoff(agent, submissions, request)).complete, false)
  assert.equal(requestWrites.size, 0)
  assert.equal((await handoff(agent, submissions, request)).sessionDone, false)
  assert.equal((await handoff(agent, submissions, request)).sessionDone, true)
  assert.equal(taskWrites.size, 1)
  assert.equal(requestWrites.size, 1)
})
