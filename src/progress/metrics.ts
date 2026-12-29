import type { Usage } from "../usage.ts"

export type Call = Partial<Usage> & Pick<Usage, "id" | "at" | "sessionID"> & {
  variant?: string; contextWindow?: number; estimatedUSD?: number
  missingTokens?: boolean; started?: number; nartaTask?: string
}

export function time(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const parts = [minutes % 60, seconds % 60]
  if (minutes >= 60) parts.unshift(Math.floor(minutes / 60))
  return parts.map(n => String(n).padStart(2, "0")).join(":")
}

export function count(n?: number) {
  if (n == null) return "—"
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

export const pct = (n: number, total: number) => total ? `${Math.round(n * 100 / total)}%` : "—"
export const input = (c: Call) => (c.input ?? 0) + (c.read ?? 0) + (c.write ?? 0)

export function metrics(calls: Call[]) {
  let tokens = 0, cached = 0, incoming = 0, cost = 0, estimated = false, missing = 0
  let start = Infinity, end = 0, duration = 0, retryCost = 0
  const events: [number, number][] = []
  for (const c of calls) {
    const usd = c.cost || c.estimatedUSD
    if (usd == null) missing++
    else {
      estimated ||= !c.cost
      cost += usd
      if (c.attempt > 1) retryCost += usd
    }
    if (!c.missingTokens) {
      incoming += input(c)
      cached += c.read ?? 0
      tokens += input(c) + (c.output ?? 0) + (c.reasoning ?? 0)
    }
    const from = c.started ?? c.at - (c.durationMs ?? 0)
    start = Math.min(start, from)
    end = Math.max(end, c.at)
    if (from < c.at) {
      duration += c.at - from
      events.push([from, 1], [c.at, -1])
    }
  }
  let concurrent = 0, peak = 0
  for (const [, delta] of events.sort(([a, x], [b, y]) => a - b || x - y)) {
    concurrent += delta
    peak = Math.max(concurrent, peak)
  }
  const price = (amount: number) => missing === calls.length ? "—" :
    `${estimated ? "~" : ""}$${amount.toFixed(2)}${missing ? "+" : ""}`
  return {
    tokens: calls.some(c => !c.missingTokens) ? tokens : null, cache: pct(cached, incoming),
    cost: price(cost), amount: cost, retry: price(retryCost), missing, duration, peak,
    elapsed: Math.max(0, end - start), average: end > start ? (duration / (end - start)).toFixed(1) : "—",
  }
}

export function breakdown(calls: Call[]) {
  const groups = new Map<string, Call[]>()
  for (const c of calls) {
    const [model, variant] = (c.model ?? "—").split("#")
    const key = `${c.role ?? "—"} · ${model} · ${c.variant ?? variant ?? "—"}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }
  return [...groups].map(([label, rows]) => ({ label, ...metrics(rows) }))
}
