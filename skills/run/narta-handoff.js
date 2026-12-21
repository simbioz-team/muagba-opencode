// Copy this function into Code Mode. Use the explicit task UUIDs and the review
// payload saved in that call when retrying after an uncertain result.
async function submitNartaHandoff(agent, submissions, session = null) {
  if (session?.signal) return { complete: false, results: [], signal: session.signal }
  const taskIds = submissions.map(({ task_id }) => task_id.toLowerCase())
  if (!taskIds.length || new Set(taskIds).size !== taskIds.length) {
    throw new Error("Specify each ready Narta task exactly once")
  }
  for (const { task_id, summary, idempotency_key } of submissions) {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(task_id) ||
        !idempotency_key?.trim() || !summary?.done?.trim() || !summary?.checked?.trim()) {
      throw new Error(`Expected a task UUID, idempotency key and done/checked summary: ${task_id}`)
    }
  }
  if (session && !taskIds.includes(session.task_id.toLowerCase())) {
    throw new Error("The agent-session request must belong to a task in the handoff")
  }

  const results = []
  for (const input of submissions) {
    const { task_id } = input
    try {
      // Success from the mutation matters: an existing Review status can be
      // the result of a GitHub trigger that has not recorded the agent's summary.
      const submitted = await agent.submit_for_review(input)
      if (String(submitted?.data?.id).toLowerCase() !== task_id.toLowerCase()) {
        throw new Error("Narta did not confirm the submission")
      }
      if (submitted.data.status_category !== "review") {
        throw new Error("Narta does not currently show the task in the review category")
      }
      results.push({ task_id, submitted: true, warnings: submitted.warnings ?? [] })
    } catch (error) {
      results.push({ task_id, submitted: false, detail: String(error) })
    }
  }
  const complete = results.every((item) => item.submitted)
  if (!complete || !session) return { complete, results }

  const { request_id, lease_id, task_id } = session
  try {
    const finished = await agent.submit_tool_result({
      request_id, lease_id, idempotency_key: `review:${request_id}:${lease_id}`,
      outcome: "done", code: "submitted_for_review", result: { task_id },
    })
    if (finished?.data?.id !== request_id || finished?.data?.state !== "done") {
      throw new Error("Narta did not confirm completion of the agent-session request")
    }
    return { complete: true, results, sessionDone: true }
  } catch (error) {
    return { complete: false, results, sessionDone: false, detail: String(error) }
  }
}
