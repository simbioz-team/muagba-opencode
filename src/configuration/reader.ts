import { readFileSync } from "node:fs"
import Ajv2020, { type AnySchema } from "ajv/dist/2020.js"
import { isNode, parseDocument } from "yaml"

export type ConfigurationValue =
  | null
  | boolean
  | string
  | number
  | ConfigurationValue[]
  | { [key: string]: ConfigurationValue }
export type Configuration = { [key: string]: ConfigurationValue }
export type ConfigurationLayer = { file: string; values: Configuration }
export type LocalOverrideCheck = (
  project: Configuration,
  candidate: Configuration,
) => { field: string; message: string } | undefined

const schemas = new Ajv2020({
  allErrors: false, ownProperties: true, addUsedSchema: false, validateFormats: false,
})

function configurationError(file: string, field: string, message: string) {
  return new Error(`${file}: ${field || "/"}: ${message}`)
}

function pointer(field: string, key: string | number) {
  return `${field}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`
}

function normalize(value: unknown, file: string, field: string): ConfigurationValue {
  if (value === null) return null
  if (typeof value === "boolean" || typeof value === "string") return value
  if (typeof value === "number") {
    if (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value
    throw configurationError(file, field, "число выходит за допустимые пределы")
  }
  if (Array.isArray(value)) return value.map((item, index) => normalize(item, file, pointer(field, index)))
  if (value instanceof Map) {
    const entries = Array.from(value, ([key, item]) => {
      if (typeof key !== "string") throw configurationError(file, field, "ключ YAML должен быть строкой")
      return [key, normalize(item, file, pointer(field, key))]
    })
    return Object.fromEntries(entries)
  }
  throw configurationError(file, field, "ожидается значение, представимое в JSON")
}

export function parseConfiguration(text: string, file: string): Configuration {
  const document = parseDocument(text, { version: "1.2", schema: "core", uniqueKeys: true })
  const problem = document.errors[0] ?? document.warnings[0]
  if (problem) throw configurationError(file, "", problem.message)
  if (document.directives.yaml.version !== "1.2") {
    throw configurationError(file, "", "ожидается YAML 1.2")
  }
  if (document.contents === null) return {}

  let value: unknown
  try {
    value = document.toJS({ mapAsMap: true, maxAliasCount: 0 })
  } catch (error) {
    throw configurationError(file, "", error instanceof Error ? error.message : String(error))
  }
  if (!(value instanceof Map)) throw configurationError(file, "", "ожидается объект YAML")
  return normalize(value, file, "") as Configuration
}

function sourceFile(sources: ReadonlyMap<string, string>, field: string, fallback: string) {
  let path = field
  for (;;) {
    const source = sources.get(path)
    if (source) return source
    const cut = path.lastIndexOf("/")
    if (cut < 0) return fallback
    path = path.slice(0, cut)
  }
}

export function validateConfiguration(
  value: Configuration,
  schema: AnySchema,
  file: string,
  sources = new Map<string, string>(),
) {
  let validate
  try {
    validate = schemas.compile(schema)
  } catch (error) {
    throw configurationError(file, "", `некорректная схема: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (validate(value)) return
  const error = validate.errors![0]
  const key = error.params.missingProperty ?? error.params.additionalProperty
  const field = typeof key === "string" ? pointer(error.instancePath, key) : error.instancePath
  throw configurationError(sourceFile(sources, field, file), field, error.message ?? error.keyword)
}

export function readConfiguration(file: string, schema: AnySchema): Configuration {
  const value = parseConfiguration(readFileSync(file, "utf8"), file)
  validateConfiguration(value, schema, file)
  return value
}

export function writeOverrideValue(text: string, path: readonly string[], value: ConfigurationValue, file: string) {
  if (!path.length) throw configurationError(file, "", "укажите поле переопределения")
  parseConfiguration(text, file)
  const document = parseDocument(text, { version: "1.2", schema: "core" })
  const previous = document.getIn(path, true)
  const replacement = document.createNode(value)
  if (isNode(previous)) {
    replacement.comment = previous.comment
    replacement.commentBefore = previous.commentBefore
    replacement.spaceBefore = previous.spaceBefore
  }
  document.setIn(path, replacement)
  return document.toString()
}

function isConfiguration(value: ConfigurationValue | undefined): value is Configuration {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)
}

function applyLayer(
  previous: Configuration,
  current: Configuration,
  file: string,
  sources: Map<string, string>,
  parent = "",
): Configuration {
  const result = new Map(Object.entries(previous))
  for (const [key, value] of Object.entries(current)) {
    const field = pointer(parent, key)
    const prior = result.get(key)
    if (isConfiguration(prior) && isConfiguration(value)) {
      if (Object.keys(value).length) sources.delete(field)
      result.set(key, applyLayer(prior, value, file, sources, field))
      continue
    }

    for (const source of sources.keys()) {
      if (source.startsWith(`${field}/`)) sources.delete(source)
    }
    if (isConfiguration(value) && Object.keys(value).length) {
      sources.delete(field)
      result.set(key, applyLayer({}, value, file, sources, field))
    } else {
      sources.set(field, file)
      result.set(key, value)
    }
  }
  return Object.fromEntries(result)
}

export function resolveConfiguration(
  schema: AnySchema,
  base: ConfigurationLayer,
  project: ConfigurationLayer,
  localLayers: readonly ConfigurationLayer[] = [],
  checkOverride?: LocalOverrideCheck,
) {
  const sources = new Map<string, string>()
  const baseline = applyLayer(applyLayer({}, base.values, base.file, sources), project.values, project.file, sources)
  validateConfiguration(baseline, schema, project.file, sources)
  let value = baseline
  for (const layer of localLayers) {
    if (!Object.keys(layer.values).length) continue
    if (!checkOverride) {
      throw configurationError(layer.file, "", "подсистема не разрешает локальные переопределения")
    }
    value = applyLayer(value, layer.values, layer.file, sources)
    validateConfiguration(value, schema, layer.file, sources)
    const problem = checkOverride(baseline, value)
    if (problem) throw configurationError(layer.file, problem.field, problem.message)
  }
  return { value, sources: Object.fromEntries(sources) }
}
