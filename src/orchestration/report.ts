import type { Run } from "../orchestration.ts"
import type { ReportSettings } from "./configuration.ts"

export type ReportInput = {
  summary: { done: string; checked: string; decisions?: string; deviations?: string; deferred?: string }
  branch?: string
  pull_request?: string
}

export function executionReport(run: Run & { complete: boolean }, input: ReportInput, settings: ReportSettings) {
  if (!input.summary?.done?.trim() || !input.summary?.checked?.trim())
    throw new Error("Describe the result and the checks actually performed")

  const steps = run.steps.map(step => {
    const attempts = step.attempts.map(({number, status, evidence, gate, head, reason, gateFailure}) =>
      ({number, status, evidence, gate, head, reason, log:gateFailure?.logPath}))
    const latest = attempts.at(-1)
    return { id:step.id, title:step.title, kind:step.kind, latest, attempts,
      writer:step.attempts.at(-1)?.route.writer }
  })
  const checks = steps.map(({id, title, latest: a}) => [
    `${id} (${title}): ${a?.status ?? "not run"}`,
    a?.head && `commit ${a.head}`,
    a?.gate && `gate ${a.gate}`,
    a?.evidence,
    a?.reason,
    a?.log,
  ].filter(Boolean).join(" — "))
  const deliveries = run.steps.flatMap(step => step.attempts.flatMap(a =>
    (a.dispatches ?? []).map(d=>({step:step.id,attempt:a.number,sessionID:a.sessionID,
      dispatch:d.id,answer:d.answerID,state:d.state,epoch:d.epoch}))))
  if (run.narta) checks.unshift(`Narta ${run.narta.taskID}, шаг ${run.narta.stepID}, круг ${run.narta.round}`)
  const sections = Object.fromEntries(settings.sections.map(name => [
    name,
    steps.filter(s => name === "changes" ? s.writer : s.kind === name).map(({id, title, latest, attempts}) =>
      settings.detail === "full" ? {id, title, latest, attempts} : {id, title, latest}),
  ]))
  // Only collect local facts. The coordinator supplies a card's artifacts and
  // verifies the current Narta conditions before calling the Narta adapter.
  return {
    complete: run.complete,
    narta:run.narta,
    deliveries,
    handoff: {
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.pull_request !== undefined ? { pull_request: input.pull_request } : {}),
      summary: { ...input.summary, checked: [input.summary.checked, ...checks].join("\n") },
    },
    sections,
  }
}
