export const kinds = ["lookup", "research", "design", "mechanical", "implementation",
  "fix", "diagnosis", "review", "acceptance"] as const
export type Work = {
  kind: typeof kinds[number]
  risk: string[]
  complexity?: "normal" | "high"
  minContext?: number
}
export type ModelRef = { providerID: string; id: string; variant?: string }
export type CatalogModel = ModelRef & {
  enabled?: boolean; status?: string; type?: string
  capabilities?: { tools?: boolean }; limit?: { context?: number }
  variants?: { id: string }[]
}
type Effort = "minimal" | "low" | "normal" | "high" | "maximum"
type Profile = "fast" | "standard" | "advanced" | "expert"
export type Policy = {
  version: 1
  profiles: Partial<Record<Profile, Partial<Record<Effort, string[]>>>>
  limits?: { workers?: number; writers?: number; experts?: number; attempts?: number }
}

export function modelName(m?: ModelRef) {
  return m?.id && m.providerID ? `${m.providerID}/${m.id}${m.variant && m.variant !== "default" ? "#" + m.variant : ""}` : null
}

export function resolveModel(ref: string, catalog: CatalogModel[], minContext = 0) {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(ref)
  if (!match) return
  const [, providerID, id, variant] = match
  const m = catalog.find(x => x.providerID === providerID && x.id === id)
  if (!m || m.enabled === false || m.status === "deprecated" || (m.type && m.type !== "chat")
      || m.capabilities?.tools !== true || (m.limit?.context ?? 0) < minContext) return
  if (variant && !m.variants?.some(v => v.id === variant)) return
  return { providerID, id, ...(variant ? { variant } : {}) }
}

type Selection = [agent: string, profile: Profile, effort: Effort]
const base: Record<Work["kind"], Selection> = {
  lookup: ["researcher-light", "fast", "minimal"],
  research: ["researcher", "standard", "normal"],
  design: ["architect", "expert", "high"],
  mechanical: ["implementer-light", "fast", "minimal"],
  implementation: ["implementer", "standard", "normal"],
  fix: ["implementer", "standard", "low"],
  diagnosis: ["implementer-deep", "advanced", "high"],
  review: ["reviewer", "advanced", "normal"],
  acceptance: ["acceptance", "standard", "normal"],
}

export function select(work: Work, repeatedDefect = false) {
  if (!kinds.includes(work.kind) || !Array.isArray(work.risk) ||
      work.risk.some(x => typeof x !== "string" || !x.trim()) ||
      (work.minContext != null && (!Number.isSafeInteger(work.minContext) || work.minContext < 0)))
    throw new Error("Invalid work kind, risk or context")
  let [agent, profile, effort] = base[work.kind]
  const writer = agent.startsWith("implementer")
  const high = work.complexity === "high" || repeatedDefect || work.risk.length > 0
  if (high) {
    if (writer) agent = "implementer-deep"
    if (agent === "reviewer") agent = "reviewer-deep"
    if (agent === "researcher-light") agent = "researcher"
    profile = work.risk.length || repeatedDefect || profile === "expert" || agent === "reviewer-deep"
      ? "expert" : "advanced"
    effort = "high"
  }
  return { agent, writer, profile, effort, reasons: [work.kind, ...work.risk,
    ...(work.complexity === "high" ? ["complex"] : []), ...(repeatedDefect ? ["repeated-defect"] : [])] }
}

export function route(policy: Policy, catalog: CatalogModel[], work: Work, repeatedDefect = false) {
  if (policy?.version !== 1) throw new Error("Expected routing policy version 1")
  const choice = select(work, repeatedDefect)
  const refs = policy.profiles?.[choice.profile]?.[choice.effort]
  const rejected: string[] = []
  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (typeof ref !== "string") throw new Error("Model references must be strings")
      const model = resolveModel(ref, catalog, work.minContext)
      if (model) return { ...choice, model, rejected }
      rejected.push(ref)
    }
  }
  throw new Error(`No eligible model: ${choice.profile}.${choice.effort} [${rejected.join(", ")}]`)
}
