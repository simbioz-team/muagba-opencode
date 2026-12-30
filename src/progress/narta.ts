import type { Run } from "../orchestration.ts"
import type { Usage } from "../usage.ts"

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const key = /^T-\d+$/
const states = ["pending", "in_progress", "in_review", "done", "dropped"]

export type Card = {
  id: string
  key: string
  title: string
  status: string
  waiting?: string
  done: number
  total: number
  steps: { id?: string; position: number; title: string; state: string; round?: number }[]
  at: number
}

export type Assignment = {
  id: string; key?: string; card?: Card; stale: boolean
  local?: { attempts: number; tokens: number | null }
}

function localTotals(sessionID: string, runs: Run[], usage: Usage[]) {
  const sessions = new Set<string>()
  for (const run of runs) {
    for (const step of run.steps) {
      for (const attempt of step.attempts) {
        if (attempt.sessionID && (run.coordinator === sessionID || attempt.sessionID === sessionID))
          sessions.add(JSON.stringify([run.task, run.assignment, run.run, step.id, attempt.number, attempt.sessionID]))
      }
    }
  }
  if (!sessions.size) return
  const seen = new Set<string>()
  let tokens = 0
  for (const row of usage) {
    if (seen.has(row.id) || !sessions.has(JSON.stringify([
      row.task, row.assignment, row.run, row.step, row.attempt, row.sessionID,
    ]))) continue
    seen.add(row.id)
    tokens += row.input + row.output + row.reasoning + row.read + row.write
  }
  return { attempts: sessions.size, tokens: seen.size ? tokens : null }
}

// Accept the complete get_task contract only. Partial mutations cannot supply
// a missing counter, status or plan from another revision.
export function cardFrom(data: any, at: number): Card | undefined {
  const fields = data?.fields ?? data
  const { progress, steps } = data ?? {}
  const status = data?.status_category ?? fields?.status_category
  if (!uuid.test(fields?.id) || !key.test(fields?.key) || typeof fields.title !== "string" ||
      typeof status !== "string" || !progress || !Array.isArray(steps)) return
  if (!steps.every(s => Number.isSafeInteger(s?.position) && s.position > 0 &&
      typeof s.title === "string" && states.includes(s.state))) return
  const plan = steps.filter(s => s.state !== "dropped")
  if (progress.total !== plan.length || progress.done !== plan.filter(s => s.state === "done").length) return
  return {
    id: fields.id, key: fields.key, title: fields.title, status, at,
    done: progress.done, total: progress.total,
    ...(typeof progress.waiting === "string" ? { waiting: progress.waiting } : {}),
    steps: plan.map(({ id, position, title, state, round }) => ({
      position, title, state, ...(uuid.test(id) ? { id } : {}),
      ...(Number.isSafeInteger(round) && round > 0 ? { round } : {}),
    })),
  }
}

// Explicit opt-in for one checkout. Never take credentials or an endpoint
// from a repository, task, RPC payload or the user's interactive MCP server.
export function readerFor(main: string, env = process.env) {
  const { MUAGBA_PROGRESS_ROOT: root, MUAGBA_PROGRESS_URL: url,
    MUAGBA_PROGRESS_TOKEN: token, MUAGBA_PROGRESS_PROJECT: project } = env
  if (root !== main || !token || !url || !project || !uuid.test(project)) return
  let base: URL
  try { base = new URL(url) } catch { return }
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) return
  return async (id: string) => {
    if (!uuid.test(id)) return
    const target = new URL(base)
    target.pathname = `${base.pathname.replace(/\/$/, "")}/v1/tasks/${id}`
    const res = await fetch(target, {
      method: "GET", headers: { Authorization: `Bearer ${token}` },
      redirect: "error", signal: AbortSignal.timeout(4500),
    })
    if (!res.ok) throw new Error("Narta unavailable")
    const { data } = await res.json()
    if (data?.fields?.project_id === project && data.fields.id === id) return data
  }
}

export function assignmentStore(read?: (id: string) => Promise<unknown>, now = Date.now) {
  const assigned = new Map<string, Set<string>>()
  const cards = new Map<string, Card>()
  const keys = new Map<string, string>()
  const observed = new Map<string, Map<string, string>>()
  const categories = new Map<string, { statusID: string; category: string }>()
  const failed = new Set<string>()
  const next = new Map<string, number>()
  const pending = new Map<string, Promise<void>>()

  function observe(event: any) {
    if (!event?.sessionID || typeof event.tool !== "string") return
    const ns = event.info?.options?.namespace
    if (ns && ns !== "narta-agent") return
    const tool = ns && !event.tool.startsWith(`${ns}_`) ? `${ns}_${event.tool}` : event.tool
    if (!/^narta-agent_(take_task|get_task|session_brief|update_task|submit_for_review)$/.test(tool)) return
    const output = event.result?.output
    if (event.status !== "completed" || event.result?.metadata?.isError ||
        !output || output.isError || output.error || output.errors?.length || output.ok === false) {
      const requested = event.input?.task_id
      const id = observed.get(event.sessionID)?.get(requested)
      if (id) failed.add(id)
      return
    }
    const data = tool === "narta-agent_session_brief" ? output.data?.task : output.data
    const fields = data?.fields ?? data
    if (!uuid.test(fields?.id) || !key.test(fields?.key)) return
    keys.set(fields.id, fields.key)
    const seen = observed.get(event.sessionID) ?? new Map<string, string>()
    seen.set(fields.key, fields.id)
    seen.set(fields.id, fields.id)
    observed.set(event.sessionID, seen)
    if (tool === "narta-agent_take_task") {
      const ids = assigned.get(event.sessionID) ?? new Set<string>()
      ids.add(fields.id)
      assigned.set(event.sessionID, ids)
    }
    const category = data.status_category ?? fields.status_category
    if (fields.status_id && category) categories.set(fields.id, { statusID: fields.status_id, category })
    const known = categories.get(fields.id)
    const card = cardFrom(!category && known && known.statusID === fields.status_id
      ? { ...data, status_category: known.category } : data, now())
    if (card) {
      cards.set(card.id, card)
      failed.delete(card.id)
    } else {
      failed.add(fields.id)
    }
    next.delete(fields.id)
  }

  function refresh(id: string) {
    if (!read) return
    if (pending.has(id)) return pending.get(id)
    if (now() < (next.get(id) ?? 0)) return
    const before = cards.get(id)
    const request = read(id).then(data => {
      if (before !== cards.get(id)) return
      const card = cardFrom(data, now())
      if (card?.id !== id) throw new Error("Invalid task")
      cards.set(id, card)
      failed.delete(id)
    }).catch(() => {
      if (before === cards.get(id)) failed.add(id)
    }).finally(() => {
      pending.delete(id)
      next.set(id, now() + (failed.has(id) ? 30_000 : 10_000))
    })
    pending.set(id, request)
    return request
  }

  async function snapshot(sessionID: string, runs: Run[], links: string[] = [], usage: Usage[] = []) {
    const ids = new Set(assigned.get(sessionID))
    for (const link of links) {
      const id = observed.get(sessionID)?.get(link)
      if (id) ids.add(id)
    }
    for (const run of runs) {
      const id = run.narta?.taskID
      if (!id || !uuid.test(id)) continue
      if (run.coordinator === sessionID ||
          run.steps.some(s => s.attempts.some(a => a.sessionID === sessionID))) ids.add(id)
    }
    await Promise.all([...ids].map(refresh))
    return [...ids].map((id): Assignment => {
      const card = cards.get(id)
      const stale = !card || failed.has(id) || now() - card.at >= 30_000
      const label = keys.get(id)
      const item: Assignment = card ? { id, card, stale } : label ? { id, key: label, stale } : { id, stale }
      const local = localTotals(sessionID, runs.filter(run => run.narta?.taskID === id), usage)
      if (local) item.local = local
      return item
    })
  }
  return { observe, snapshot }
}
