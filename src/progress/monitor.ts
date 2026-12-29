import type { Run } from "../orchestration.ts"
import type { pipelinePlan } from "../diagnostics/pipeline.ts"
import type { TaskProgress } from "../task-progress.ts"
import type { Assignment } from "./narta.ts"
import { breakdown, count, input, metrics, pct, time, type Call } from "./metrics.ts"

export type Section = "attention" | "agents" | "tasks" | "session"
export type Row = {
  id: string; section: Section; text: string; wide?: string; note?: string
  parent?: string; open?: boolean; tone?: "warn" | "good" | "muted"
}
export type Info = {
  id: string; parentID?: string; projectID?: string; agent?: string
  model?: { id: string; variant?: string; providerID: string }
  time: { created: number; updated: number; busy?: number; idle?: number }
}
type Snapshot = {
  plan?: ReturnType<typeof pipelinePlan>
  owner: Info; children: Info[]; calls: Call[]; runs: Run[]; cards: Assignment[]
  progress: TaskProgress | null; now: number; slots?: number; warnings?: string[]
}

const states = {
  done: "готово", pending: "ожидает", in_progress: "в работе", in_review: "ревью",
  failed: "ошибка", blocked: "блокировка", accepted: "принято", starting: "запуск",
  running: "в работе", rework: "доработка", checking: "проверка", review: "приёмка",
  cancelled: "отменена", new: "новая", triage: "разбор",
}
const sign = (s: string) => ["done", "accepted"].includes(s) ? "✓" :
  ["blocked", "failed"].includes(s) ? "×" : s === "pending" ? "○" : "●"
const short = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + "…" : s
const scope = (r: { task?: string; assignment?: string; run?: string }) => JSON.stringify([r.task, r.assignment, r.run])
const isBusy = (s: Info) => (s.time.busy ?? 0) > (s.time.idle ?? 0)
const status = (s: string) => states[s] ?? s
const price = (m: ReturnType<typeof metrics>) => `${count(m.tokens)} · ${m.cost} · кэш ${m.cache}`

export function monitorRows(data: Snapshot): Row[] {
  const { owner, cards, progress, now } = data
  const sessions = [owner, ...data.children.filter(c => c.parentID === owner.id && c.projectID === owner.projectID)]
  const ids = new Set(sessions.map(s => s.id))
  const runs = data.runs.flatMap(r => {
    if (r.coordinator === owner.id) {
      for (const step of r.steps) for (const a of step.attempts) if (a.sessionID) ids.add(a.sessionID)
      return [r]
    }
    if (!r.narta) return []
    const steps = r.steps.map(step => ({ ...step, attempts: step.attempts.filter(a => a.sessionID === owner.id) }))
      .filter(step => step.attempts.length)
    return steps.length ? [{ ...r, steps, budgetUSD: undefined }] : []
  })
  const byScope = new Map(runs.map(r => [scope(r), r]))
  const calls = [...new Map(data.calls.filter(c => ids.has(c.sessionID)).map(c => [c.id, c])).values()]
    .sort((a, b) => a.at - b.at)
  const rows: Row[] = []
  const warnings = new Set(data.warnings)
  const active = sessions.filter(isBusy)
  const history = sessions.filter(s => s !== owner && !isBusy(s))
  const add = (section: Section, id: string, text: string, options: Partial<Row> = {}) =>
    rows.push({ section, id, text, ...options })
  const detail = (section: Section, parent: string, suffix: string, text: string, note?: string) =>
    add(section, `${parent}:${suffix}`, text, { parent, ...(note ? { note } : {}) })

  function totals(section: Section, id: string, list: Call[], parent?: string) {
    const m = metrics(list)
    const retries = new Set(list.filter(c => c.attempt > 1).map(c => JSON.stringify([scope(c), c.step, c.attempt])))
    const people = new Set(list.map(c => c.sessionID))
    const summary = parent ? ` · аг. ${people.size} · ↻${retries.size}` : ""
    add(section, id, `${parent ? "Итого" : "Сессия"} · ${time(parent ? m.elapsed : now - owner.time.created)} · ${m.cost}${summary}`,
      { ...(parent ? { parent } : {}), note: `${count(m.tokens)} ток. · кэш ${m.cache}` })
    detail(section, id, "calls", `Вызовов ${list.length} · сессий ${people.size}`,
      `Активны ${parent ? active.filter(s => people.has(s.id)).length : active.length} · ожидание слота —`)
    detail(section, id, "retry", `Повторы ${retries.size} · ${m.retry}`)
    detail(section, id, "parallel", `Время вызовов ${time(m.duration)}`, `Одновременно: ср. ${m.average} · пик ${m.peak || "—"}`)
    if (m.missing) detail(section, id, "missing", `Без тарифа: ${m.missing}`)
    for (const group of breakdown(list)) detail(section, id, group.label, group.label, price(group))
  }

  const agents = [owner, ...active.filter(s => s !== owner)]
  const working = active.filter(s => s !== owner).length
  add("agents", "agents", `Агенты · работают ${active.length}`, { open: true })
  add("agents", "columns", "Роль        Модель   Конт. Кэш", {
    wide: "Роль         Шаг           Модель    Конт. Кэш", parent: "agents", tone: "muted",
  })
  function agent(s: Info, parent: string) {
    const id = `agent:${s.id}`
    const own = calls.filter(c => c.sessionID === s.id)
    const last = own.findLast(c => c.source === "assistant" || c.source === "compaction")
    const m = metrics(own)
    const model = s.model?.id ?? last?.model?.split("#")[0].split("/").at(-1) ?? "—"
    const variant = last?.variant ?? last?.model?.split("#")[1]
    const same = !!last && (!s.model || last.model?.split("#")[0] === `${s.model.providerID}/${model}` &&
      (!variant || !s.model.variant || variant === s.model.variant))
    const effort = s.model?.variant ?? (same ? variant : undefined) ?? "—"
    const role = s.agent ?? last?.role ?? "—"
    const duplicate = sessions.filter(other => other.agent === s.agent)
    const index = duplicate.length > 1 ? `${duplicate.indexOf(s) + 1}` : ""
    const step = runs.flatMap(r => r.steps).find(st => st.attempts.some(a => a.sessionID === s.id))
    const context = same && !last.missingTokens && last.source === "assistant" && last.contextWindow
      ? `~${pct(input(last), last.contextWindow)}` : "—"
    const label = `${isBusy(s) ? "●" : "○"} ${(short(role, 8 - index.length) + index).padEnd(8)}`
    const name = model.replace(/^gpt-\d+(\.\d+)?-/i, "")
    const line = (n: number) => `${short(name, n).padEnd(n)} ${effort[0].toUpperCase()} ${context.padStart(5)} ${m.cache.padStart(4)}`
    add("agents", id, `${label} ${line(6)}`, { parent, wide: `${label} ${short(step?.id ?? "—", 11).padEnd(11)} ${line(9)}` })
    detail("agents", id, "role", `${role} · ${model} · ${effort}`, step?.title)
    detail("agents", id, "time", `${isBusy(s) ? "В работе" : "Не занят"} · обновление ${time(now - s.time.updated)} назад`)
    detail("agents", id, "usage", price(m), `Последний вход ${same && last.source === "assistant" ? count(input(last)) : "—"} / ${same ? count(last.contextWindow) : "—"}`)
    if (last) detail("agents", id, "last", `Вызов ${time(now - last.at)} назад`, last.model)
    const attempt = step?.attempts.find(a => a.sessionID === s.id)
    if (attempt) detail("agents", id, "attempt", `Попытка ${attempt.number} · ${time((attempt.ended ?? now) - attempt.started)}`,
      `${attempt.branch ?? "—"} · ${attempt.gate ?? "нет проверки"}`)
    detail("agents", id, "id", `Открыть сессию · ${s.id}`)
  }
  for (const s of agents) agent(s, "agents")
  detail("agents", "agents", "slots", `Заняты дочерние: ${working} · лимит ${data.slots ?? "—"}`)
  const pending = runs.filter(r => !r.closed && !r.stopped).flatMap(r => r.steps.filter(s => !s.attempts.length))
  if (pending.length) detail("agents", "agents", "waiting", `Без запуска: ${pending.length}`)
  if (history.length) {
    add("agents", "history", `История · ${history.length}`, { parent: "agents" })
    for (const s of history) agent(s, "history")
  }

  function pipeline(parent: string, run: Run, list: Call[]) {
    const root = `${parent}:${scope(run)}`
    const round = run.narta?.round ? ` · круг ${run.narta.round}` : ""
    add("tasks", root, `${run.assignment} · ${run.run}${round}${run.paused ? " · пауза" : ""}`, { parent, open: true })
    if (run.paused) warnings.add(`${run.task} · пауза`)
    for (const step of run.steps) {
      const id = `${root}:${step.id}`
      const latest = step.attempts.at(-1)
      const state = latest?.status ?? "pending"
      const needs = step.needs?.filter(n => run.steps.find(s => s.id === n)?.attempts.at(-1)?.status !== "accepted")
      const note = needs?.length ? `Ждёт: ${needs.join(", ")}` : status(state)
      add("tasks", id, `${sign(state)} ${step.id} ${step.title}`, { parent: root, note })
      const stage = step.kind && data.plan?.stage(step.kind, step.risk)
      if (stage) detail("tasks", id, "planned", `План: ${stage.label} → ${stage.agent}`)
      if (!latest) detail("tasks", id, "pending", run.stopped || run.closed ? "Пропущено" : "○ Запуск ожидается",
        "Чекпоинт · нет запуска")
      for (const a of step.attempts) {
        const key = `${id}:${a.number}`
        const part = list.filter(c => c.step === step.id && c.attempt === a.number && c.sessionID === a.sessionID)
        const m = metrics(part)
        const reason = a.reason === "reconciliation-required" ? "Нужна сверка" : a.reason
        if (a === latest && (reason || ["blocked", "failed"].includes(state)))
          warnings.add(`${run.task} ${step.id} · ${reason || note}`)
        add("tasks", key, `${sign(a.status)} ${a.number}. ${a.route.agent} · ${status(a.status)}`,
          { parent: id, open: a === latest, note: `${time((a.ended ?? now) - a.started)} · ${price(m)}` })
        if (reason) detail("tasks", key, "reason", reason)
        if (!part.length) detail("tasks", key, "model", "Фактическая модель: —")
        for (const g of breakdown(part)) detail("tasks", key, g.label, g.label, price(g))
        for (const [i, record] of [...(a.previousGates ?? []), a].entries()) {
          const gate = `${key}:gate:${i}`
          const result = ({pass: "пройден", block: "ошибка", "read-only": "без записи", "no-check": "пропуск",
            timeout: "таймаут"})[record.gate] ?? record.gate ?? (a.gateClaim ? "выполняется" : "нет результата")
          add("tasks", gate, `Чекпоинт ${i + 1} · ${result}`, { parent: key, ...(record.head ? { note: record.head.slice(0, 10) } : {}) })
          if (record.checks?.length) {
            for (const c of record.checks) detail("tasks", gate, c.check, `${c.outcome === "passed" ? "✓" : "×"} ${c.check}`,
              `${c.reused ? "Из отчёта · " : ""}${c.outcome} · ${c.duration_ms} мс`)
          } else detail("tasks", gate, "none", ["read-only", "no-check"].includes(record.gate) ? "Не запускался" : "Нет списка проверок")
        }
        const gate = `${key}:gate:${a.previousGates?.length ?? 0}`
        if (a.gateFailure?.logPath) detail("tasks", gate, "log", `Журнал: ${a.gateFailure.logPath}`)
      }
    }
  }

  const local = runs.filter(r => !r.narta)
  const hasPlan = !cards.length && progress && !progress.feature.startsWith("· шаги ")
  const planned = hasPlan ? progress.tasks : []
  const done = cards.filter(c => c.card?.status === "done").length + planned.filter(t => t.status === "done").length
  const total = cards.length + planned.length
  add("tasks", "tasks", total ? `Задачи · ${cards.some(c => !c.card) ? "—" : done}/${total} готовы` : "Задачи", { open: true })
  const attributed = new Set<string>()
  for (const item of cards) {
    const card = item.card
    const id = `task:${item.id}`
    const key = card?.key ?? item.key ?? item.id
    const linked = runs.filter(r => r.narta?.taskID === item.id)
    const list = calls.filter(c => c.task ? byScope.get(scope(c))?.narta?.taskID === item.id : c.nartaTask === key)
    for (const c of list) attributed.add(c.id)
    const m = metrics(list)
    const current = card?.steps.filter(s => ["in_progress", "in_review"].includes(s.state)) ?? []
    const position = current.length && current.length <= 3 ? `Шаг${current.length > 1 ? "и" : ""} ${current.map(s => s.position).join(",")}` :
      current.length ? `В работе ${current.length} · готово ${card.done}` : `Готово ${card?.done ?? "—"}`
    if (item.stale) warnings.add(`${key} · ${card ? `устарело ${time(now - card.at)} назад` : "нет снимка Narta"}`)
    if (card?.waiting) warnings.add(`${key} · ${({ question: "ждёт ответа", confirmation: "подтверждение", review: "приёмка" })[card.waiting] ?? card.waiting}`)
    add("tasks", id, `${key} ${card?.title ?? "· нет данных"}`, { parent: "tasks",
      note: `${position}/${card?.total ?? "—"} · ${time(m.elapsed)} ${m.cost}` })
    if (card) detail("tasks", id, "progress", `${status(card.status)} · готово ${card.done}/${card.total}`)
    for (const s of card?.steps ?? []) {
      const step = `${id}:${s.id ?? s.position}`
      add("tasks", step, `${sign(s.state)} ${s.position} ${s.title}`, { parent: id, note: status(s.state) })
      const matches = linked.filter(r => r.narta.stepID === s.id)
      if (!matches.length) detail("tasks", step, "none", "Нет привязанных запусков")
      for (const r of matches) pipeline(step, r, list.filter(c => scope(c) === scope(r)))
    }
    for (const r of linked.filter(r => !card?.steps.some(s => s.id === r.narta.stepID)))
      pipeline(id, r, list.filter(c => scope(c) === scope(r)))
    totals("tasks", `${id}:total`, list, id)
  }
  for (const task of planned) detail("tasks", "tasks", task.id, `${sign(task.status)} ${task.id} ${task.title}`,
    `${status(task.status)} · ${count(task.tokens)} ток.`)
  for (const r of local) {
    const id = `local:${scope(r)}`
    const list = calls.filter(c => scope(c) === scope(r))
    for (const c of list) attributed.add(c.id)
    const m = metrics(list)
    add("tasks", id, `Локально · ${r.task}`, { parent: "tasks",
      note: `${r.steps.filter(s => s.attempts.at(-1)?.status === "accepted").length}/${r.steps.length} · ${time(m.elapsed)} ${m.cost}` })
    pipeline(id, r, list)
    totals("tasks", `${id}:total`, list, id)
  }
  if (!total && !local.length) detail("tasks", "tasks", "none", "Нет поручений · /progress 001")
  totals("session", "session", calls)
  const unassigned = calls.filter(c => !attributed.has(c.id))
  if (unassigned.length) detail("session", "session", "unassigned", `Без привязки · ${unassigned.length}`, price(metrics(unassigned)))
  for (const r of runs) {
    if (r.budgetUSD == null) continue
    const spent = metrics(calls.filter(c => scope(c) === scope(r)))
    detail("session", "session", scope(r), `${r.task} · ${spent.cost} / $${r.budgetUSD}`,
      `Остаток без резервов: ${spent.missing ? "—" : (r.budgetUSD - spent.amount).toFixed(2) + " USD"}`)
    if (spent.amount >= r.budgetUSD) warnings.add(`${r.task} · бюджет исчерпан`)
  }
  if (warnings.size) {
    add("attention", "attention", `! ${[...warnings][0]}${warnings.size > 1 ? ` (+${warnings.size - 1})` : ""}`, { tone: "warn" })
    for (const text of warnings) detail("attention", "attention", text, text)
  }
  return rows
}
