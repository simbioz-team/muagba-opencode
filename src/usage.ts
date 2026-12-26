import { modelName, type ModelRef } from "./routing.ts"

export type Scope = { task: string; assignment: string; run: string }
export type Binding = Scope & {
  step: string; attempt: number; sessionID: string; role: string; requested?: string
}
export type Usage = Binding & {
  id: string; at: number; source: string; model: string | null; cost: number | null
  input: number; output: number; reasoning: number; read: number; write: number
  durationMs?: number
}

// A session's totals are cumulative. Only per-call events are additive.
export function usageCollector(binding: (id: string) => Binding | undefined, save: (row: Usage) => void) {
  const collect = callCollector(binding)
  return (event: any) => {
    const call = collect(event)
    if (call?.owner && !call.row.missingTokens) save({...call.owner, ...call.row})
  }
}

export function callCollector(binding: (id: string) => Binding | undefined) {
  const starts = new Map<string, { model: ModelRef; agent?: string; started: number; binding?: Binding }>()
  return (event: any) => {
    const { type, data, created } = event
    if (!data?.sessionID) return
    const key = `${data.sessionID}:${data.assistantMessageID}`
    if (type === "session.step.started") {
      if (!data.assistantMessageID || starts.has(key)) return
      const owner = binding(data.sessionID)
      // The tool creating the plan can be called between step.started and step.ended.
      starts.set(key, { model: data.model, agent: data.agent, started: data.started, binding: owner })
      if (starts.size > 1024) starts.delete(starts.keys().next().value!)
      return
    }
    const step = type === "session.step.ended" || type === "session.step.failed"
    // Compaction also emits usage.recorded: charge it only once.
    if (!step && type !== "session.usage.recorded" && type !== "session.compaction.ended") return
    if (type === "session.usage.recorded" && data.source === "compaction") return
    if (!(step ? data.assistantMessageID : event.id)) return
    const start = step ? starts.get(key) : undefined
    if (step) starts.delete(key)
    const owner = start?.binding ?? binding(data.sessionID)
    const { input = 0, output = 0, reasoning = 0, cache } = data.tokens ?? {}
    const model: ModelRef | undefined = start?.model ?? data.model
    return {owner, model, agent: start?.agent ?? data.agent, row: {
      id: step ? key : event.id, at: created,
      source: step ? "assistant" : type === "session.compaction.ended" ? "compaction" : data.source ?? "compaction",
      model: modelName(model),
      cost: Number.isFinite(data.cost) ? data.cost : null,
      input, output, reasoning, read: cache?.read ?? 0, write: cache?.write ?? 0,
      started: start?.started, failed: type === "session.step.failed" || data.finish === "error",
      missingTokens: !data.tokens,
      durationMs: start ? created - start.started : undefined,
    }}
  }
}

type Rate = {tier?: {size:number}; input:number; output:number; cache:{read:number;write:number}}
export type Prices = Map<string, Rate[]>
function estimate(row: Usage, prices: Prices) {
  const context = row.input + row.read + row.write
  const rates = prices.get(row.model?.split("#")[0] ?? "")
  if (!Array.isArray(rates)) return null
  const rate = rates.filter(r => !r.tier || context > r.tier.size)
    .sort((a,b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0]
  if (!rate?.cache || ![rate.input,rate.output,rate.cache.read,rate.cache.write].some(n => n > 0)) return null
  const amount = (row.input * rate.input + (row.output + row.reasoning) * rate.output +
    row.read * rate.cache.read + row.write * rate.cache.write) / 1e6
  return Number.isFinite(amount) ? amount : null
}
function totals() {
  return { calls: 0, input: 0, output: 0, reasoning: 0, read: 0, write: 0,
    tokens: 0, recordedUSD: 0, unpriced: 0, mismatches: 0, estimatedUSD: 0, withoutEstimate: 0 }
}
function add(t: ReturnType<typeof totals>, u: Usage & {estimatedUSD: number | null}) {
  t.calls++
  for (const field of ["input", "output", "reasoning", "read", "write"] as const) {
    t[field] += u[field]
    t.tokens += u[field]
  }
  if (u.cost == null || u.cost === 0) t.unpriced++
  else t.recordedUSD += u.cost
  if (u.estimatedUSD == null) t.withoutEstimate++
  else t.estimatedUSD += u.estimatedUSD
  if (u.requested && u.model && u.source === "assistant" && u.requested !== u.model) t.mismatches++
}

export type UsageFilter = Partial<Scope> & { from?: number; until?: number }
export function report(rows: Usage[], parents: Map<string, string>, filter: UsageFilter = {}, prices: Prices = new Map()) {
  const seen = new Set<string>()
  const total = totals()
  const groups = new Map<string, ReturnType<typeof totals>>()
  function group(dim: string, ...key: unknown[]) {
    const id = JSON.stringify([dim, ...key])
    if (!groups.has(id)) groups.set(id, totals())
    return groups.get(id)!
  }
  const calls = []
  const {from, until, ...match} = filter
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    if ((from != null && row.at < from) || (until != null && row.at >= until)) continue
    if (Object.entries(match).some(([key, value]) => value && row[key as keyof Scope] !== value)) continue
    const u = {...row, estimatedUSD: estimate(row, prices)}
    calls.push(u)
    const scope = [u.task, u.assignment, u.run]
    add(total, u)
    add(group("task", u.task), u)
    add(group("assignment", u.task, u.assignment), u)
    add(group("run", ...scope), u)
    add(group("model", u.model?.split("#")[0] ?? null), u)
    add(group("variant", u.model), u)
    add(group("role", u.role), u)
    add(group("attempt", ...scope, u.step, u.attempt), u)
    const ancestors = new Set<string>()
    for (let step = u.step; step; step = parents.get(JSON.stringify([...scope, step]))!) {
      if (ancestors.has(step)) throw new Error("Cyclic accounting hierarchy")
      ancestors.add(step)
      add(group("step", ...scope, step), u)
    }
  }
  return { total, groups: Array.from(groups, ([id, values]) => {
    const [dimension, ...key] = JSON.parse(id)
    return { dimension, key, ...values, shareOfRecordedUSD: total.recordedUSD ? values.recordedUSD / total.recordedUSD : null }
  }), calls }
}

export function csv(rows: (Usage & {estimatedUSD: number | null})[]) {
  const columns = ["task","assignment","run","step","attempt","role","requested","sessionID","id","at",
    "source","model","input","output","reasoning","read","write","cost","estimatedUSD","durationMs"] as const
  return [columns.join(","), ...rows.map(row => columns.map(k => {
    const text = String(row[k] ?? "").replace(/^[=+@-]/, "'$&")
    return `"${text.replaceAll('"', '""')}"`
  }).join(","))].join("\n")
}
