import {readers, requiresWriterIsolation} from "./permissions.ts"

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
export const profileNames = ["fast", "standard", "advanced", "expert"] as const
export const effortNames = ["minimal", "low", "normal", "high", "maximum"] as const
const limitNames = ["workers", "writers", "experts", "attempts"] as const
export type Profile = typeof profileNames[number]
export type Effort = typeof effortNames[number]
type Profiles = Partial<Record<Profile, Partial<Record<Effort, string[]>>>>
export type Limits = { workers?: number; writers?: number; experts?: number; attempts?: number }
export type Preset = {
  description?: string
  profiles: Profiles
  limits?: Limits
}
export type Policy = {
  version: 1
  profiles: Profiles
  limits?: Limits
} | {
  version: 2
  active: string
  presets: Record<string, Preset>
}
export const modelPattern = /^[\w.-]+\/[\w./:-]+(?:#[\w.-]+)?$/
const presetNamePattern = /^[\w.-]+$/

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function profiles(value: unknown): Profiles {
  if (!object(value)) throw new Error("Invalid routing policy: profiles")
  const result: Profiles = {}
  for (const profile of profileNames) {
    if (value[profile] === undefined) continue
    if (!object(value[profile]))
      throw new Error(`Invalid routing policy: ${profile}`)
    const efforts: Partial<Record<Effort, string[]>> = {}
    for (const effort of effortNames) {
      const refs = value[profile][effort]
      if (refs === undefined) continue
      if (!Array.isArray(refs) || refs.some(ref => typeof ref !== "string" || !modelPattern.test(ref)))
        throw new Error("Invalid routing model")
      efforts[effort] = refs
    }
    result[profile] = efforts
  }
  return result
}

function limits(value: unknown): Limits | undefined {
  if (value === undefined) return
  if (!object(value)) throw new Error("Invalid routing limits")
  const result: Limits = {}
  for (const name of limitNames) {
    const number = value[name]
    if (number === undefined) continue
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)
      throw new Error(`Invalid routing limit: ${name}`)
    result[name] = number
  }
  return result
}

// Sanitize a routing policy for transport to a worker Location. Only known
// fields and model references survive; project secrets never leave the main checkout.
export function normalizeRoutingPolicy(data: unknown): Policy | undefined {
  if (data === undefined) return
  if (!object(data)) throw new Error("Invalid routing policy")
  if (data.version === 1) {
    return {
      version: 1,
      profiles: profiles(data.profiles),
      ...(data.limits !== undefined ? {limits: limits(data.limits)} : {}),
    }
  }
  if (data.version !== 2 || typeof data.active !== "string" || !data.active ||
      !object(data.presets) || !Object.keys(data.presets).length)
    throw new Error("Invalid routing policy")
  const entries: [string, Preset][] = []
  for (const [name, raw] of Object.entries(data.presets)) {
    if (!presetNamePattern.test(name) || !object(raw))
      throw new Error("Invalid routing policy")
    if (raw.description !== undefined && typeof raw.description !== "string")
      throw new Error("Invalid routing preset description")
    entries.push([name, {
      ...(typeof raw.description === "string" ? {description: raw.description} : {}),
      profiles: profiles(raw.profiles),
      ...(raw.limits !== undefined ? {limits: limits(raw.limits)} : {}),
    }])
  }
  const presets = Object.fromEntries(entries)
  if (!Object.hasOwn(presets, data.active)) throw new Error(`Unknown routing preset: ${data.active}`)
  return {version: 2, active: data.active, presets}
}

export function resolvePreset(policy: Policy, name?: string) {
  if (policy?.version === 1) {
    if (name !== undefined && name !== "default")
      throw new Error(`Unknown routing preset: ${name}`)
    return {name: "default", preset: {profiles: policy.profiles, limits: policy.limits} as Preset}
  }
  if (policy?.version !== 2) throw new Error("Expected routing policy version 1 or 2")
  const active = name ?? policy.active
  const preset = Object.hasOwn(policy.presets, active) ? policy.presets[active] : undefined
  if (!preset) throw new Error(`Unknown routing preset: ${active}`)
  return {name: active, preset}
}

export function routingPresetNames(policy: Policy) {
  return policy?.version === 2 ? Object.keys(policy.presets) : ["default"]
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

// A profile can select a peer or a stronger role, but cannot turn a read-only
// step into a writer, substitute a role with different duties, or bypass escalation.
export const configurableRoles = {
  lookup: ["researcher-light", "researcher"],
  mechanical: ["implementer-light", "implementer", "implementer-deep"],
  implementation: ["implementer", "implementer-deep"],
  fix: ["implementer", "implementer-deep"],
  review: ["reviewer", "reviewer-deep"],
} as const
export type SelectionOverrides = {
  [K in keyof typeof configurableRoles]?: typeof configurableRoles[K][number]
}
const promotedSlots: Record<string, [Profile, Effort]> = {
  researcher: ["standard", "normal"],
  implementer: ["standard", "normal"],
  "implementer-deep": ["advanced", "high"],
  "reviewer-deep": ["expert", "high"],
}

export function select(work: Work, repeatedDefect = false, overrides?: SelectionOverrides) {
  if (!kinds.includes(work.kind) || !Array.isArray(work.risk) ||
      work.risk.some(x => typeof x !== "string" || !x.trim()) ||
      (work.minContext != null && (!Number.isSafeInteger(work.minContext) || work.minContext < 0)))
    throw new Error("Invalid work kind, risk or context")
  let [agent, profile, effort] = base[work.kind]
  const writer = requiresWriterIsolation(agent)
  const alternative = overrides?.[work.kind as keyof SelectionOverrides]
  if (alternative && alternative !== agent) {
    agent = alternative
    const slot = promotedSlots[agent]
    if (slot) [profile, effort] = slot
  }
  const high = work.complexity === "high" || repeatedDefect || work.risk.length > 0
  if (high) {
    // Escalate within the work family, not by permission to edit.
    if (work.kind === "mechanical" || work.kind === "implementation" || work.kind === "fix")
      agent = "implementer-deep"
    if (work.kind === "review") agent = "reviewer-deep"
    if (agent === "researcher-light") agent = "researcher"
    profile = work.risk.length || repeatedDefect || profile === "expert" || agent === "reviewer-deep"
      ? "expert" : "advanced"
    effort = "high"
  }
  if (writer !== requiresWriterIsolation(agent) || (!writer && !readers.has(agent)))
    throw new Error(`Inconsistent legacy role permissions for ${work.kind}: ${agent}`)
  return { agent, writer, profile, effort, reasons: [work.kind, ...work.risk,
    ...(work.complexity === "high" ? ["complex"] : []), ...(repeatedDefect ? ["repeated-defect"] : [])] }
}

export function route(policy: Policy, catalog: CatalogModel[], work: Work,
                      repeatedDefect = false, presetName?: string, overrides?: SelectionOverrides) {
  const normalized = normalizeRoutingPolicy(policy)
  if (!normalized) throw new Error("Missing routing policy")
  const {name, preset} = resolvePreset(normalized, presetName)
  const choice = select(work, repeatedDefect, overrides)
  const refs = preset.profiles?.[choice.profile]?.[choice.effort]
  const rejected: string[] = []
  if (Array.isArray(refs)) {
    for (const ref of refs) {
      if (typeof ref !== "string") throw new Error("Model references must be strings")
      const model = resolveModel(ref, catalog, work.minContext)
      if (model)
        return {...choice, model, rejected, ...(normalized.version === 2 ? {preset: name} : {})}
      rejected.push(ref)
    }
  }
  throw new Error(`No eligible model: ${choice.profile}.${choice.effort} [${rejected.join(", ")}]`)
}
