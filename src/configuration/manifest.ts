import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import type { AnySchema } from "ajv/dist/2020.js"
import { parseConfiguration, validateConfiguration } from "./reader.ts"

export type ConfigurationDefinition = {
  path: string
  description: string
  example: string
  defaults: string
  schemaVersion: number
  schema: AnySchema
}

type Manifest = {
  muagbaVersion: string
  schemaVersions: Record<string, number>
  managedFiles: Record<string, string>
}

const manifestName = "manifest.json"

function checksum(text: string) {
  return createHash("sha256").update(text).digest("hex")
}

function directoryPath(root: string, name: string) {
  const parts = name.split("/")
  if (parts.some(part => !/^[a-zA-Z0-9._-]+$/.test(part) || part === "." || part === "..")) {
    throw new Error(`Недопустимый путь конфигурации: ${name}`)
  }
  let path = root
  for (const part of parts) {
    path = join(path, part)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Конфигурация не использует символические ссылки: ${path}`)
    }
  }
  return path
}

function writeNewFile(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, { flag: "wx" })
}

function userFile(definition: ConfigurationDefinition) {
  const target = relative(dirname(definition.path), `defaults/${definition.path}`).split(sep).join("/")
  const reference = target.startsWith(".") ? target : `./${target}`
  return [
    definition.description,
    "",
    "Укажите только изменения относительно базовых настроек MUAGBA.",
    `Базовые настройки: ${reference}`,
    "",
    "Пример:",
    ...definition.example.trimEnd().split("\n"),
    "",
  ].map(line => line ? `# ${line}` : "#").join("\n") + "\n"
}

export function readProjectManifest(project: string): Manifest | undefined {
  const root = resolve(project)
  const path = directoryPath(root, `.muagba/${manifestName}`)
  if (!existsSync(path)) return
  const value = JSON.parse(readFileSync(path, "utf8"))
  if (!value || typeof value.muagbaVersion !== "string" || !value.muagbaVersion.trim() ||
      !value.schemaVersions || !value.managedFiles ||
      Array.isArray(value.schemaVersions) || Array.isArray(value.managedFiles) ||
      typeof value.schemaVersions !== "object" || typeof value.managedFiles !== "object") {
    throw new Error(`${path}: неверная структура манифеста`)
  }
  for (const [file, version] of Object.entries(value.schemaVersions)) {
    if (!Number.isSafeInteger(version) || Number(version) < 1 ||
        !Object.hasOwn(value.managedFiles, `defaults/${file}`)) {
      throw new Error(`${path}: неверная версия схемы ${file}`)
    }
  }
  for (const [file, hash] of Object.entries(value.managedFiles)) {
    if (!file.startsWith("defaults/") || !/^[a-f0-9]{64}$/.test(String(hash))) {
      throw new Error(`${path}: недопустимая запись ${file}`)
    }
    const managedPath = directoryPath(root, `.muagba/${file}`)
    if (checksum(readFileSync(managedPath, "utf8")) !== hash) {
      throw new Error(`${managedPath}: базовые настройки изменены, восстановите их из Git`)
    }
  }
  return value
}

export function initializeProjectConfiguration(
  project: string,
  muagbaVersion: string,
  definitions: readonly ConfigurationDefinition[],
) {
  const root = resolve(project)
  const manifestPath = directoryPath(root, `.muagba/${manifestName}`)
  const previous = readProjectManifest(root)
  if (previous) return previous

  const inputPaths = definitions.map(definition => definition.path)
  if (new Set(inputPaths).size !== inputPaths.length || inputPaths.some(path =>
    !path.endsWith(".yaml") || /^(defaults|local|runtime)\//.test(path))) {
    throw new Error("Повторяющийся или служебный путь файла настроек")
  }
  const defaults = definitions.map(definition => {
    const defaultName = `defaults/${definition.path}`
    const file = directoryPath(root, `.muagba/${defaultName}`)
    const user = directoryPath(root, `.muagba/${definition.path}`)
    const parsed = parseConfiguration(definition.defaults, file)
    validateConfiguration(parsed, definition.schema, file)
    if (existsSync(file) && readFileSync(file, "utf8") !== definition.defaults) {
      throw new Error(`${file}: базовые настройки отличаются; требуется явное обновление`)
    }
    return { definition, defaultName, file, user }
  })

  const manifest: Manifest = {
    muagbaVersion,
    schemaVersions: Object.fromEntries(definitions.map(entry => [entry.path, entry.schemaVersion])),
    managedFiles: Object.fromEntries(defaults.map(entry => [entry.defaultName, checksum(entry.definition.defaults)])),
  }
  for (const entry of defaults) {
    if (!existsSync(entry.file)) writeNewFile(entry.file, entry.definition.defaults)
    if (!existsSync(entry.user)) writeNewFile(entry.user, userFile(entry.definition))
  }
  writeNewFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
  return manifest
}

export function requireConfigurationSchema(
  manifest: Manifest,
  file: string,
  supportedVersions: readonly number[],
) {
  const version = manifest.schemaVersions[file]
  if (!supportedVersions.includes(version)) {
    throw new Error(`${file}: версия схемы ${version ?? "не указана"} не поддерживается; обновите конфигурацию проекта`)
  }
}
