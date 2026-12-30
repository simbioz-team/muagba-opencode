import { existsSync, lstatSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { mechanisms } from "../configuration/general.ts"
import { readSafe } from "../configuration/update-store.ts"
import {
  parseConfiguration, readConfiguration, readProjectConfiguration, readProjectManifest, resolveConfiguration,
  type ConfigurationDefinition,
} from "../configuration/index.ts"
import {
  effortNames, normalizeRoutingPolicy, profileNames, configurableRoles, modelPattern,
  type Limits, type Policy, type SelectionOverrides,
} from "../routing.ts"

export const maxPlanSteps = 500
export const reportSections = ["changes", "review", "acceptance"] as const
export type ReportSettings = {
  detail: "summary" | "full"
  sections: (typeof reportSections)[number][]
}
export type Settings = {
  managed?: boolean
  maxPlanSteps: number
  policy?: Policy
  roles: SelectionOverrides
  maxAttempts?: number
  maxReworkCycles: number
  reuseVerifiedEvidence: boolean
  parallelism: Omit<Limits, "attempts">
  reporting: ReportSettings
}
export type RoutingSelection = { source: "yaml" | "legacy"; policy: Policy }

const object = (properties: Record<string, object>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
})
const enumeration = (values: readonly string[]) => ({ type: "string", enum: values })
const limit = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
const presetName = { type: "string", pattern: "^[\\w.-]+$" }
const models = { type: "array", items: { type: "string", pattern: modelPattern.source } }
const efforts = object(Object.fromEntries(effortNames.map(name => [name, models])))
const profiles = object(Object.fromEntries(profileNames.map(name => [name, efforts])))
const schemas = {
  config: object({ managed:{type:"boolean"}, maxPlanSteps: { ...limit, maximum: maxPlanSteps } }, ["maxPlanSteps"]),
  routing: {
    ...object({
      roles: object(Object.fromEntries(Object.entries(configurableRoles)
        .filter(([kind]) => kind !== "review").map(([kind, roles]) => [kind, enumeration(roles)]))),
      active: presetName,
      presets: {
        type: "object", minProperties: 1, propertyNames: presetName,
        additionalProperties: object({ description: { type: "string" }, profiles }, ["profiles"]),
      },
    }),
    dependentRequired: { active: ["presets"], presets: ["active"] },
  },
  execution: object({ maxAttempts: limit }),
  review: object({
    normalRole: enumeration(configurableRoles.review),
    maxReworkCycles: { ...limit, minimum: 0 },
  }, ["normalRole", "maxReworkCycles"]),
  acceptance: object({ reuseVerifiedEvidence: { type: "boolean" } }, ["reuseVerifiedEvidence"]),
  parallelism: object({ workers: limit, writers: limit, experts: limit }),
  reporting: object({
    detail: enumeration(["summary", "full"]),
    sections: { type: "array", uniqueItems: true, items: enumeration(reportSections) },
  }, ["detail", "sections"]),
}
const examples = {
  config: "maxPlanSteps: 200",
  routing: "roles:\n  implementation: implementer-deep",
  execution: "maxAttempts: 2",
  review: "normalRole: reviewer-deep\nmaxReworkCycles: 1",
  acceptance: "reuseVerifiedEvidence: false",
  parallelism: "workers: 3\nwriters: 2\nexperts: 1",
  reporting: "detail: full\nsections: [changes, review, acceptance]",
}
type Topic = keyof typeof schemas
const topics = Object.keys(schemas) as Topic[]
const bundledFile = (name: Topic) => new URL(`./defaults/${name}.yaml`, import.meta.url)
const projectFile = (root: string, name: Topic) => join(root, `.muagba/orchestration/${name}.yaml`)
const defaultFile = (root: string, name: Topic) => join(root, `.muagba/defaults/orchestration/${name}.yaml`)

export function orchestrationDefinitions(): ConfigurationDefinition[] {
  return topics.map(name => ({
    path: `orchestration/${name}.yaml`,
    description: `Настройки оркестрации (${name}); см. docs/orchestrator.md.`,
    example: examples[name],
    schemaVersion: 1,
    defaults: readFileSync(bundledFile(name), "utf8"),
    schema: schemas[name],
  }))
}

export function hasOrchestrationOverrides(root: string) {
  return topics.some(name => [projectFile(root, name), defaultFile(root, name)]
    .some(file => lstatSync(file, { throwIfNoEntry: false })))
}

export function defaultReporting() {
  return readConfiguration(fileURLToPath(bundledFile("reporting")), schemas.reporting) as ReportSettings
}

function readOverride(file: string) {
  // The installed path uses configuration's manifest checks. Match its
  // no-symlink rule when reading an explicit override before installation.
  for (const path of [dirname(dirname(file)), dirname(file), file]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`${path}: конфигурация не использует символические ссылки`)
  }
  return existsSync(file) ? parseConfiguration(readFileSync(file, "utf8"), file) : {}
}

function unregisteredOrchestration(root:string, manifest=readProjectManifest(root)) {
  return topics.flatMap(name=>{
    const relative=`orchestration/${name}.yaml`
    if (Object.hasOwn(manifest?.schemaVersions ?? {},relative) ||
        !lstatSync(defaultFile(root,name),{throwIfNoEntry:false})) return []
    const path=`.muagba/defaults/${relative}`
    const text=readSafe(root,path)
    if (text===null) return []
    if (text!==readFileSync(bundledFile(name),"utf8"))
      throw new Error(`${path}: база вне манифеста отличается от поставки. Сверьте файл с Git перед обновлением.`)
    return [path]
  })
}

export function checkOrchestration(root:string) {
  const missing=unregisteredOrchestration(root)
  if (missing.length)
    throw new Error(`${missing.join(", ")}: восстановите регистрацию через /muagba-base/permissions-update`)
  const settings=readOrchestrationSettings(root)
  if ((settings?.managed ?? mechanisms(root)?.orchestration==="managed") && !effectiveRouting(root,settings))
    throw new Error("Для managed требуется маршрутизация: настройте пресеты YAML или .opencode/routing.json")
}

export function readOrchestrationSettings(root: string): Settings | undefined {
  if (!hasOrchestrationOverrides(root)) return
  const manifest = readProjectManifest(root)
  // A checkout may restore an older manifest. Only the bundled defaults
  // may stand in for detached files, after an exact comparison.
  unregisteredOrchestration(root,manifest)
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  function read<T>(name: Topic): T {
    const relative = `orchestration/${name}.yaml`
    if (manifest && Object.hasOwn(manifest.schemaVersions, relative)) {
      return readProjectConfiguration(root, relative, version, [1], schemas[name])!.value as T
    }
    const base = fileURLToPath(bundledFile(name))
    const project = projectFile(root, name)
    const defaults = parseConfiguration(readFileSync(base, "utf8"), base)
    return resolveConfiguration(schemas[name], { file: base, values: defaults },
      { file: project, values: readOverride(project) }).value as T
  }
  const { active, presets, roles } = read<{
    active?: string; presets?: Record<string, unknown>; roles?: SelectionOverrides
  }>("routing")
  let policy: Policy | undefined
  if (presets) {
    if (!active || !Object.hasOwn(presets, active))
      throw new Error(`${projectFile(root, "routing")}: /active: неизвестный пресет ${active}`)
    policy = normalizeRoutingPolicy({ version: 2, active, presets })
  }
  const { normalRole, maxReworkCycles } = read<{
    normalRole: "reviewer" | "reviewer-deep"; maxReworkCycles: number
  }>("review")
  const mode = mechanisms(root)?.orchestration
  return {
    ...read<{ maxPlanSteps: number }>("config"),
    ...(mode === undefined ? {} : {managed:mode === "managed"}),
    policy, roles: { ...roles, review: normalRole }, maxReworkCycles,
    ...read<{ maxAttempts?: number }>("execution"),
    ...read<{ reuseVerifiedEvidence: boolean }>("acceptance"),
    parallelism: read<Settings["parallelism"]>("parallelism"),
    reporting: read<ReportSettings>("reporting"),
  }
}

export function legacyRoutingFile(root: string) {
  return join(root, ".opencode/routing.json")
}

export function effectiveRouting(root: string, settings: Settings | undefined): RoutingSelection | undefined {
  if (settings?.policy) return { source: "yaml", policy: settings.policy }
  const file = legacyRoutingFile(root)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  for (const path of [dirname(file), file]) {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Unexpected symlink: ${path}`)
  }
  let raw: unknown
  try { raw = JSON.parse(readFileSync(file, "utf8")) }
  catch { throw new Error(`Invalid JSON: ${file}`) }
  return { source: "legacy", policy: normalizeRoutingPolicy(raw)! }
}
