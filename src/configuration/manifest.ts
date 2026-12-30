import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { AnySchema } from "ajv/dist/2020.js"
import compatibility from "./compatibility.json" with { type: "json" }
import { parseConfiguration, resolveConfiguration, validateConfiguration, writeOverrideValue } from "./reader.ts"
import { readSafe, readSafeImage, type Change } from "./update-store.ts"
import type { Mechanisms } from "./general.ts"
import { effectiveChanges } from "./update-details.ts"

export type ConfigurationDefinition = {
  path: string
  description: string
  example: string
  defaults: string
  schemaVersion: number
  schema: AnySchema
  redactDetails?: (path: readonly string[]) => boolean
}

export type ConfigurationEntryPoint = { path: string; text: string; mode: number }
export type ConfigurationProposal = {
  definitions: readonly ConfigurationDefinition[]
  entryPoints?: readonly ConfigurationEntryPoint[]
  mechanisms?: Mechanisms
  equivalentMechanisms?: (keyof Mechanisms)[]
  activatingOrchestration?: boolean
  routingEvidence?: unknown
  permissionBase?: string
  missing?: { path:string; reason:string }[]
}

type Manifest = {
  muagbaVersion: string
  schemaVersions: Record<string, number>
  managedFiles: Record<string, string>
}

const manifestName = "manifest.json"
const ignoreRules = ["/local/", "/runtime/"]
const projectIgnore = ignoreRules.join("\n") + "\n"

function checksum(text: string) {
  return createHash("sha256").update(text).digest("hex")
}

function directoryPath(root: string, name: string) {
  const parts = name.split("/")
  if (parts.some(part => !/^[a-zA-Z0-9._-]+$/.test(part) || part === "." || part === "..")) {
    throw new Error(`Недопустимый путь конфигурации: ${name}`)
  }
  let path = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) {
      throw new Error(`Конфигурация не использует символические ссылки: ${path}`)
    }
    if (stat && (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error(`Путь конфигурации занят другим типом файла: ${path}`)
    }
  }
  return path
}

function writeNewFile(file: string, content: string, mode?: number) {
  mkdirSync(dirname(file), { recursive: true })
  const draft = join(dirname(file), `.muagba-install-${randomUUID()}.tmp`)
  const fd = openSync(draft, "wx", mode)
  try {
    writeFileSync(fd, content)
    fsyncSync(fd)
    linkSync(draft, file)
  } finally {
    closeSync(fd)
    unlinkSync(draft)
  }
}

function hasRequiredIgnoreRules(text: string) {
  if (text.includes("\0")) return false
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/)
  // Require our anchored rules after any negation: a later wildcard can reopen either directory.
  const lastNegation = lines.findLastIndex(line => line.startsWith("!"))
  const rules = new Set(lines.slice(lastNegation + 1).map(line => line.replace(/ +$/, "")))
  return ignoreRules.every(rule => rules.has(rule))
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
  entryPoints: readonly ConfigurationEntryPoint[] = [],
) {
  const root = resolve(project)
  const manifestPath = directoryPath(root, `.muagba/${manifestName}`)
  const ignorePath = directoryPath(root, ".muagba/.gitignore")
  const ignoreExists = existsSync(ignorePath)
  if (ignoreExists && !hasRequiredIgnoreRules(readFileSync(ignorePath, "utf8"))) {
    throw new Error(`${ignorePath}: добавьте /local/ и /runtime/ в конец файла, чтобы настройки остались локальными`)
  }
  const previous = readProjectManifest(root)
  if (previous) {
    if (!ignoreExists) writeNewFile(ignorePath, projectIgnore)
    return previous
  }

  const inputPaths = definitions.map(definition => definition.path)
  if (new Set(inputPaths).size !== inputPaths.length || inputPaths.some(path =>
    !path.endsWith(".yaml") || /^(defaults|local|runtime)\//.test(path) ||
    inputPaths.some(other => other.startsWith(`${path}/`)))) {
    throw new Error("Повторяющийся или служебный путь файла настроек")
  }
  const defaults = definitions.map(definition => {
    const defaultName = `defaults/${definition.path}`
    const file = directoryPath(root, `.muagba/${defaultName}`)
    const user = directoryPath(root, `.muagba/${definition.path}`)
    const parsed = parseConfiguration(definition.defaults, file)
    validateConfiguration(parsed, definition.schema, file)
    if (existsSync(user)) {
      resolveConfiguration(definition.schema, { file, values: parsed }, {
        file: user, values: parseConfiguration(readFileSync(user, "utf8"), user),
      })
    }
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
  const pending: {file: string; text: string; mode?: number}[] = []
  for (const { path, text, mode } of entryPoints) {
    const file = directoryPath(root, path)
    if (!existsSync(file)) pending.push({ file, text, mode })
    else if (readFileSync(file, "utf8") !== text || !(lstatSync(file).mode & 0o100)) {
      throw new Error(`${file}: существующая точка входа; требуется явный переход`)
    }
  }
  pending.push(...defaults.flatMap(entry => [
    { file: entry.file, text: entry.definition.defaults },
    { file: entry.user, text: userFile(entry.definition) },
  ]).filter(entry => !existsSync(entry.file)))
  if (!ignoreExists) pending.unshift({ file: ignorePath, text: projectIgnore })
  const created: typeof pending = []
  try {
    for (const entry of pending) {
      writeNewFile(entry.file, entry.text, entry.mode)
      created.push(entry)
    }
    writeNewFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
  } catch (error) {
    // Сохраняем файлы, которые уже изменены другим участником.
    for (const { file, text } of created.toReversed()) {
      try {
        if (lstatSync(file).isFile() && readFileSync(file, "utf8") === text) unlinkSync(file)
      } catch {
        // Если файл исчез или недоступен, исходная ошибка остаётся причиной отказа.
      }
    }
    throw error
  }
  return manifest
}

export function planConfigurationUpdate(
  root: string, version: string, proposal: ConfigurationProposal,
) {
  const { definitions, mechanisms, equivalentMechanisms = [], permissionBase, entryPoints = [] } = proposal
  const manifestPath = `.muagba/${manifestName}`
  const initialManifest = readSafe(root, manifestPath)
  const current = readProjectManifest(root)
  if (initialManifest !== readSafe(root, manifestPath)) throw new Error("Манифест изменился при чтении")
  const upgrade = !!current && current.muagbaVersion !== version
  if (upgrade) {
    const installed = parseVersion(version)
    const configured = parseVersion(current.muagbaVersion)
    if (!installed || !configured || installed[0] !== configured[0] ||
        installed[1] < configured[1] || (installed[1] === configured[1] && installed[2] < configured[2]))
      throw new Error("Поставленная версия несовместима с манифестом; используйте штатный откат или миграцию")
  }
  const next: Manifest = {
    muagbaVersion: version,
    schemaVersions: { ...current?.schemaVersions },
    managedFiles: { ...current?.managedFiles },
  }
  const changes = new Map<string, Change>()
  const details = new Map<string, string[]>()
  const activationDetails: string[] = []
  // An older linked plugin cannot load a newer manifest. Keep the version
  // change in the confirmed transaction so rollback restores it as well.
  let compatible = !proposal.activatingOrchestration && !upgrade
  function stage(path: string, after: string | null, before = readSafe(root, path)) {
    const image = readSafeImage(root,path)
    if (image.text !== before) throw new Error(`${path}: файл изменился при сверке`)
    changes.set(path, {
      path, before, after, expectedMode:before === null ? undefined : image.mode,
      targetMode:before === null && after !== null ? 0o644 : undefined,
    })
  }
  const layer = (file: string, text: string) => ({ file, values: parseConfiguration(text, file) })
  const supplied = new Set(definitions.map(d => d.path))
  const installingChecks = definitions.some(d=>d.path.startsWith("checks/") &&
    !Object.hasOwn(current?.schemaVersions ?? {},d.path))
  for (const { path, text, mode } of entryPoints) {
    const {text:before,mode:actualMode} = readSafeImage(root,path)
    if (before !== null && before !== text) throw new Error(`${path}: существующая точка входа`)
    if (before === null) {
      changes.set(path,{path,before,after:text,targetMode:mode})
      details.set(path,[`Штатная точка входа; режим ${mode.toString(8)}`])
      compatible = false
    } else {
      if (!(actualMode & 0o100)) throw new Error(`${path}: нужна исполняемая точка входа`)
      stage(path,before,before)
    }
  }
  for (const definition of definitions) {
    const {path, defaults, schema, schemaVersion} = definition
    const baseName = `defaults/${path}`
    const basePath = `.muagba/${baseName}`
    const userPath = `.muagba/${path}`
    const previous = readSafe(root, basePath)
    if (Object.hasOwn(next.managedFiles, baseName)) {
      if (previous === null || checksum(previous) !== next.managedFiles[baseName])
        throw new Error(`${basePath}: управляемая база изменилась после проверки`)
      if (next.schemaVersions[path] !== schemaVersion)
        throw new Error(`${basePath}: для смены версии схемы нужна отдельная миграция`)
    } else if (previous !== null && previous !== defaults) {
      throw new Error(`${basePath}: происхождение существующей базы не подтверждено`)
    }
    if (previous !== null && !Object.hasOwn(next.schemaVersions,path)) {
      compatible = false
      activationDetails.push(`Восстановить регистрацию ${basePath}: совпадает с поставкой. Сохраните базу и манифест одним коммитом.`)
    }
    const user = readSafe(root, userPath)
    const override = layer(userPath, user ?? "")
    const registeringGeneral = path === "config.yaml" && !Object.hasOwn(current?.schemaVersions ?? {},path)
    let updatedUser = user ?? userFile(definition)
    if (path === "config.yaml" && mechanisms) {
      const currentModes = override.values.mechanisms as Mechanisms | undefined
      for (const [key,value] of Object.entries(mechanisms)) {
        if (currentModes?.[key as keyof Mechanisms] === undefined)
          updatedUser = writeOverrideValue(updatedUser,["mechanisms",key],value,userPath)
      }
    }
    const future = resolveConfiguration(schema, layer(basePath, defaults), layer(userPath,updatedUser)).value
    const registeringChecks = installingChecks && path.startsWith("checks/")
    const before = registeringGeneral || registeringChecks ? {} :
      resolveConfiguration(schema, layer(basePath, previous ?? defaults), override).value
    if (path === "config.yaml" && mechanisms) {
      const currentModes = {
        ...Object.fromEntries(equivalentMechanisms.map(key=>[key,mechanisms[key]])),
        ...before.mechanisms as Mechanisms | undefined,
      }
      if (Object.keys(currentModes).length) before.mechanisms = currentModes
    }
    if (path === "config.yaml") {
      const currentModes = before.mechanisms as Mechanisms | undefined
      const requested = future.mechanisms as Mechanisms | undefined
      if (requested?.orchestration === "managed" && currentModes?.orchestration !== "managed" &&
          mechanisms?.orchestration !== "managed")
        throw new Error(`${userPath}: новый режим managed требует подтверждённой маршрутизации`)
      if (requested?.permissions === "layered" && currentModes?.permissions !== "layered" && mechanisms?.permissions !== "layered")
        throw new Error(`${userPath}: новый режим layered требует проверенной базы политики`)
      if (requested?.checks === "planner" && currentModes?.checks !== "planner" && mechanisms?.checks !== "planner")
        throw new Error(`${userPath}: новый режим planner требует проверенного профиля и лаунчера`)
    }
    if (!isDeepStrictEqual(before, future)) compatible = false
    const effects = effectiveChanges(before,future,definition.redactDetails)
    if (previous !== defaults)
      details.set(basePath,effects.length ? effects : ["Базовый YAML обновляется; действующие значения сохраняются"])
    else if (registeringChecks && effects.length)
      activationDetails.push(`${basePath}:`,...effects)
    if (path === "orchestration/config.yaml" && proposal.activatingOrchestration)
      details.set(basePath,["Начнёт действовать управляемая оркестрация; делегирование пойдёт через muagba_run"])
    if (user !== updatedUser)
      details.set(userPath,path === "config.yaml" && effects.length ? effects :
        ["Добавляется файл проектных переопределений с примерами; правила остаются в профиле"])
    next.schemaVersions[path] = schemaVersion
    next.managedFiles[baseName] = checksum(defaults)
    stage(basePath, defaults, previous)
    stage(userPath, updatedUser, user)
  }
  for (const [path, schemaVersion] of Object.entries(current?.schemaVersions ?? {})) {
    if (supplied.has(path)) continue
    const baseName = `defaults/${path}`
    const basePath = `.muagba/${baseName}`
    const previous = readSafe(root, basePath)
    if (previous === null || checksum(previous) !== next.managedFiles[baseName])
      throw new Error(`${basePath}: управляемая база изменилась после проверки`)
    if (!path.startsWith("orchestration/")) {
      // Another subsystem still owns this registered file.
      requireConfigurationSchema(current!, path, version, [schemaVersion])
      stage(basePath, previous, previous)
      continue
    }
    compatible = false
    stage(basePath, null, previous)
    details.set(basePath,["Удаляется зарегистрированная устаревшая база. Проектный YAML сохраняется"])
    delete next.managedFiles[baseName]
    delete next.schemaVersions[path]
  }
  const ignorePath = ".muagba/.gitignore"
  const ignore = readSafe(root, ignorePath)
  if (ignore !== null && !hasRequiredIgnoreRules(ignore))
    throw new Error(`${ignorePath}: добавьте /local/ и /runtime/ после исключений`)
  stage(ignorePath, ignore ?? projectIgnore, ignore)
  if (permissionBase !== undefined) {
    const path = ".muagba/permissions/base.yaml"
    const before = readSafe(root,path)
    if (before === null) {
      stage(path,permissionBase,null)
      compatible = false
      details.set(path,["Создаётся проектная база; начинают действовать многослойная политика и её правила по умолчанию"])
    }
  }
  stage(manifestPath, isDeepStrictEqual(current, next) ? initialManifest : JSON.stringify(next, null, 2)+"\n", initialManifest)
  if (!isDeepStrictEqual(current,next)) details.set(manifestPath,[
    `Версия поставки: ${current?.muagbaVersion ?? "—"} → ${version}`,
    ...upgrade ? [`До подтверждения обновите плагин в связанных рабочих деревьях до ${version}. Старая версия не прочитает новый манифест.`] : [],
    ...effectiveChanges(current?.schemaVersions ?? {},next.schemaVersions),
    ...activationDetails,
  ])
  return { changes: [...changes.values()], compatible, details }
}

const parseVersion = (text: string) => /^\d+\.\d+\.\d+$/.test(text) ? text.split(".").map(Number) : undefined

export function requireConfigurationSchema(
  manifest: Manifest,
  file: string,
  installedVersion: string,
  supportedVersions: readonly number[],
) {
  const current = parseVersion(installedVersion)
  const configured = parseVersion(manifest.muagbaVersion)
  const matrix: Record<string,Record<string,Record<string,number>>> = compatibility
  const supported = current && configured && matrix[current.slice(0,2).join(".")]?.[configured.slice(0,2).join(".")]?.[file]
  const compatible = typeof supported === "number" && supported === manifest.schemaVersions[file]
  if (installedVersion !== manifest.muagbaVersion && (!current || !configured ||
      current[0] !== configured[0] || (current[0] === 0 && current[1] !== configured[1] && !compatible) ||
      current[1] < configured[1] || (current[1] === configured[1] && current[2] < configured[2]))) {
    throw new Error(`${file}: MUAGBA ${installedVersion} несовместима с конфигурацией ${manifest.muagbaVersion}`)
  }
  const version = manifest.schemaVersions[file]
  if (!supportedVersions.includes(version)) {
    throw new Error(`${file}: версия схемы ${version ?? "не указана"} не поддерживается; обновите конфигурацию проекта`)
  }
}

export function readProjectConfiguration(
  project: string,
  file: string,
  installedVersion: string,
  supportedVersions: readonly number[],
  schema: AnySchema,
) {
  const root = resolve(project)
  const manifest = readProjectManifest(root)
  if (!manifest) return undefined
  requireConfigurationSchema(manifest, file, installedVersion, supportedVersions)
  const layer = (name: string, optional = false) => {
    const path = directoryPath(root, `.muagba/${name}`)
    return { file: path, values: optional && !existsSync(path) ? {} : parseConfiguration(readFileSync(path, "utf8"), path) }
  }
  return resolveConfiguration(schema, layer(`defaults/${file}`), layer(file, true))
}
