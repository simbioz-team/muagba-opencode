import { pipelinePlan } from "../diagnostics/pipeline.ts"
import type { progressSource, TaskProgress } from "../task-progress.ts"
import type { Assignment } from "./narta.ts"
import { monitorRows, type Info } from "./monitor.ts"
import type { Call } from "./metrics.ts"

type Source = ReturnType<typeof progressSource>
type List = (input: { parentID: string; cursor?: string }) =>
  Promise<{ data: Info[]; cursor: { next?: string | null } }>
type Read = (ids: string[], from: number, rows: Source["usage"]) => Promise<Call[]>

export async function collectMonitor(owner: Info, source: Source, cards: Assignment[],
  progress: TaskProgress | null, root: string, list: List, read?: Read, main = root) {
  const children: Info[] = []
  const warnings: string[] = []
  let slots: number | undefined
  let plan: ReturnType<typeof pipelinePlan> | undefined
  try {
    plan = pipelinePlan(root, main)
    slots = plan.settings?.parallelism.workers ?? plan.preset?.preset.limits?.workers
  } catch {
    warnings.push("Неизвестен лимит исполнителей")
  }
  try {
    let cursor: string | undefined
    do {
      const page = await list({ parentID: owner.id, ...(cursor ? { cursor } : {}) })
      children.push(...page.data.filter(s => s.parentID === owner.id && s.projectID === owner.projectID))
      cursor = page.cursor.next ?? undefined
    } while (cursor)
  } catch {
    warnings.push("Список агентов неполон")
  }
  const ids = new Set([owner.id, ...children.map(s => s.id)])
  for (const run of source.runs) {
    if (run.coordinator !== owner.id) continue
    for (const step of run.steps) for (const attempt of step.attempts)
      if (attempt.sessionID) ids.add(attempt.sessionID)
  }
  const legacy = source.usage.filter(row => ids.has(row.sessionID))
  let calls: Call[] = legacy
  try {
    if (read) calls = await read([...ids], owner.time.created, legacy)
    else warnings.push("Нет полного журнала расходов")
  } catch {
    warnings.push("Расходы неполны")
  }
  return monitorRows({ owner, children, runs: source.runs, calls, cards, progress, slots, warnings, plan, now: Date.now() })
}
