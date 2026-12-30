// Правила имён веток и рабочих деревьев: чтение и проверка без побочных
// эффектов. Источник — `.opencode/branch-rules.json` проекта; нет проектного
// файла — дефолт каркаса плагина `template/.opencode/branch-rules.json`.
//
// Здесь живёт то, что раньше было зашито в `muagba_dispatch`: ветка
// `feature/<ключ>`, дерево `feature-<ключ>`. Теперь имена задаёт файл, и
// dispatch обязан проверить их ДО `ctx.worktree.create`: неверное имя —
// ошибка, а не дерево, которое потом никто не найдёт.
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { slug } from "./worktree.ts"
import { guardsOff } from "./config.ts"
import { execFileSync } from "node:child_process"

export type BranchRules = {
  delivery?: { base: string; remote?: string | null; pushEveryTasks?: number; allowUnprotected?: boolean;
    merge?: { method: "merge" | "squash" | "rebase"; requiredChecks: string[]; workflow?: string } }
  protected: string[]
  branches: Record<string, string>
  key: string
  worktrees: { agent: string[]; task: string[]; legacy: string[] }
}

export type LoadedRules = {
  rules: BranchRules
  path: string
  /** Проектный файл, а не дефолт каркаса. */
  fromProject: boolean
}

export class BranchRulesError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BranchRulesError"
  }
}

export const GROUPS = ["agent", "task", "legacy"] as const
export const VERSION = String.raw`[0-9]+(?:\.[0-9]+)*`
export const PLACEHOLDERS = ["<key>", "<version>", "<task>"]

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "")
}

/** Проверка схемы. Пустой список ошибок — правила годятся. */
export function validateRules(raw: unknown): { errors: string[]; rules?: BranchRules } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: ["правила должны быть объектом JSON"] }
  }
  const data = raw as Record<string, unknown>
  const errors: string[] = []
  const known = new Set(["protected", "branches", "key", "worktrees", "delivery"])
  const delivery = data.delivery as BranchRules["delivery"]
  if ("delivery" in data && (!delivery || !isStringList(data.protected) ||
      !data.protected.includes(delivery.base) ||
      Object.keys(delivery).some(k => !["base","remote","pushEveryTasks","merge","allowUnprotected"].includes(k)) ||
      ("allowUnprotected" in delivery && typeof delivery.allowUnprotected !== "boolean") ||
      (delivery.remote != null && (typeof delivery.remote !== "string" || !/^[a-zA-Z0-9][\w.-]*$/.test(delivery.remote))) ||
      ("pushEveryTasks" in delivery && (!Number.isSafeInteger(delivery.pushEveryTasks) || delivery.pushEveryTasks! < 1)))) {
    errors.push("delivery: проверь base, remote и pushEveryTasks")
  }
  if (delivery && typeof delivery === "object" && "merge" in delivery) {
    const merge = delivery.merge
    if (!merge || typeof merge !== "object" || Array.isArray(merge) ||
        Object.keys(merge).some(key => !["method","requiredChecks","workflow"].includes(key)) ||
        !["merge","squash","rebase"].includes(merge.method) || !isStringList(merge.requiredChecks) ||
        ("workflow" in merge && (typeof merge.workflow !== "string" || !merge.workflow.trim())))
      errors.push("delivery.merge: нужны method и requiredChecks, workflow — имя файла или workflow")
  }
  const unknown = Object.keys(data).filter((key) => !key.startsWith("_") && !known.has(key)).sort()
  if (unknown.length) errors.push("неизвестные поля: " + unknown.join(", "))

  if (!isStringList(data.protected) || data.protected.length === 0) {
    errors.push("protected: нужен непустой список имён защищённых веток")
  }

  const key = data.key
  if (typeof key !== "string" || !key.trim()) {
    errors.push("key: нужно регулярное выражение для ключа задачи")
  } else {
    try {
      new RegExp(key)
    } catch (error) {
      errors.push(`key: битое регулярное выражение (${String(error)})`)
    }
  }

  const branches = data.branches
  if (!branches || typeof branches !== "object" || Array.isArray(branches)
      || Object.keys(branches).length === 0) {
    errors.push("branches: нужен непустой объект «вид → шаблон ветки»")
  } else {
    for (const [name, template] of Object.entries(branches as Record<string, unknown>)) {
      if (typeof template !== "string" || !template.trim()) {
        errors.push(`branches.${name}: шаблон ветки должен быть непустой строкой`)
        continue
      }
      const found = template.match(/<[^>]*>/g) ?? []
      const bad = found.filter((item) => !PLACEHOLDERS.includes(item))
      if (bad.length) {
        errors.push(`branches.${name}: неизвестная подстановка ${bad.join(", ")}; `
          + "допустимы <key>, <task> и <version>")
      } else if (found.length === 0) {
        errors.push(`branches.${name}: в шаблоне «${template}» нет <key> или <version> — `
          + "имя ветки нечем проверить")
      }
    }
  }

  const worktrees = data.worktrees
  if (!worktrees || typeof worktrees !== "object" || Array.isArray(worktrees)) {
    errors.push("worktrees: нужен объект с группами " + GROUPS.join(", "))
  } else {
    const treeData = worktrees as Record<string, unknown>
    const unknownGroups = Object.keys(treeData).filter((group) => !(GROUPS as readonly string[]).includes(group))
    if (unknownGroups.length) errors.push("worktrees: неизвестные группы " + unknownGroups.join(", "))
    for (const group of GROUPS) {
      const value = treeData[group]
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) {
        errors.push(`worktrees.${group}: нужен список непустых glob-шаблонов`)
        continue
      }
      for (const pattern of value) {
        if (/[<>]/.test(pattern)) {
          errors.push(`worktrees.${group}: «${pattern}» — подстановки <key> не поддерживаются, нужен glob (*, ?)`)
        }
      }
    }
  }

  if (errors.length) return { errors }
  return {
    errors,
    rules: {
      delivery,
      protected: [...(data.protected as string[])],
      branches: { ...(data.branches as Record<string, string>) },
      key: data.key as string,
      worktrees: {
        agent: [...((data.worktrees as Record<string, string[]>).agent ?? [])],
        task: [...((data.worktrees as Record<string, string[]>).task ?? [])],
        legacy: [...((data.worktrees as Record<string, string[]>).legacy ?? [])],
      },
    },
  }
}

function loadFile(path: string, fromProject: boolean): LoadedRules {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new BranchRulesError(`${path}: не читается или битый JSON (${String(error)})`)
  }
  const parsed = validateRules(raw)
  if (!parsed.rules) throw new BranchRulesError(`${path}: ${parsed.errors.join("; ")}`)
  return { rules: parsed.rules, path, fromProject }
}

/** Правила проекта; дефолт каркаса — только если проектного файла нет. */
export function loadRules(projectDir: string, pluginRoot: string = PLUGIN_ROOT): LoadedRules {
  const projectPath = join(projectDir, ".opencode", "branch-rules.json")
  if (existsSync(projectPath)) return loadFile(projectPath, true)
  const defaultPath = join(pluginRoot, "template", ".opencode", "branch-rules.json")
  if (!existsSync(defaultPath)) {
    throw new BranchRulesError(`нет ни ${projectPath}, ни дефолта каркаса ${defaultPath}`)
  }
  return loadFile(defaultPath, false)
}

// --------------------------------------------------------------------------
// Сопоставление
// --------------------------------------------------------------------------
function branchRegex(template: string, key: string): RegExp {
  const source = template
    .split(/(<key>|<version>|<task>)/g)
    .filter(Boolean)
    .map((part) => {
      if (part === "<key>") return `(?:${key})`
      if (part === "<task>") return "t(?:[0-9]{3,}|-[1-9][0-9]*)"
      if (part === "<version>") return `(?:${VERSION})`
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    })
    .join("")
  return new RegExp(`^(?:${source})$`)
}

function wildcard(pattern: string): RegExp {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  return new RegExp(`^${source}$`)
}

export function matchBranch(rules: BranchRules, name: string):
  { ok: boolean; kind: string; template: string } {
  const value = String(name ?? "")
  if (!value) return { ok: false, kind: "", template: "" }
  if (rules.protected.includes(value)) return { ok: true, kind: "protected", template: "protected" }
  for (const [kind, template] of Object.entries(rules.branches)) {
    if (branchRegex(template, rules.key).test(value)) return { ok: true, kind, template }
  }
  return { ok: false, kind: "", template: "" }
}

export function expectedBranches(rules: BranchRules): string[] {
  return Object.values(rules.branches)
}

export function worktreePatterns(rules: BranchRules): string[] {
  const out: string[] = []
  for (const group of GROUPS) {
    for (const pattern of rules.worktrees[group] ?? []) {
      if (!out.includes(pattern)) out.push(pattern)
    }
  }
  return out
}

export function matchWorktree(rules: BranchRules, name: string):
  { ok: boolean; group: string; pattern: string } {
  const value = String(name ?? "").trim().replace(/\/+$/, "")
  if (!value) return { ok: false, group: "", pattern: "" }
  const candidates = [value]
  const base = value.split("/").pop() ?? ""
  if (base && base !== value) candidates.push(base)
  for (const group of GROUPS) {
    for (const pattern of rules.worktrees[group] ?? []) {
      const re = wildcard(pattern)
      if (candidates.some((candidate) => re.test(candidate))) {
        return { ok: true, group, pattern }
      }
    }
  }
  return { ok: false, group: "", pattern: "" }
}

export function consistencyErrors(rules: BranchRules): string[] {
  const errors: string[] = []
  const task = rules.worktrees.task ?? []
  if (!GROUPS.some((group) => (rules.worktrees[group] ?? []).length)) {
    errors.push("worktrees: нет ни одного шаблона — cleaner не узнает деревьев")
  }
  for (const [kind, template] of Object.entries(rules.branches)) {
    if (!template.includes("<key>")) continue
    const sample = template.replace("<key>", "x").replaceAll("/", "-")
    if (!task.some((pattern) => wildcard(pattern).test(sample))) {
      errors.push(`ветка ${kind} «${template}» даёт дерево ${sample.replace("-x", "-*")}, `
        + `а worktrees.task его не ловит: ${task.length ? task.join(", ") : "(пусто)"}`)
    }
  }
  for (const group of ["agent", "task"] as const) {
    if (!(rules.worktrees[group] ?? []).length) {
      errors.push(`worktrees.${group}: пусто — такие деревья не узнаются`)
    }
  }
  return errors
}

export function branchError(loaded: LoadedRules, name: string): string {
  return `ветка '${name}' не соответствует правилам имён (${loaded.path}).\n`
    + `Ожидается один из шаблонов: ${expectedBranches(loaded.rules).join(", ")}\n`
    + `где <key> — ${loaded.rules.key}, <version> — ${VERSION}.`
}

// --------------------------------------------------------------------------
// План запуска исполнителя
// --------------------------------------------------------------------------
export type DispatchInput = {
  feature?: string
  branch?: string
  agent: string
  now?: number
  projectDir: string
  pluginRoot?: string
}

export type DispatchPlan = {
  base?: string
  taskParent?: string
  feature?: string
  branch?: string
  worktree: string
  rules: LoadedRules
}

// Shared by dispatch and the delivery check cache. Route validation belongs
// to the same interpreter used by the installed Git hooks.
function deliveryParent(projectDir: string, branch: string, base: string, pluginRoot = PLUGIN_ROOT) {
  const script = join(pluginRoot, "scripts", "branch_rules.py")
  try {
    const route = JSON.parse(execFileSync("python3", [script, "--cwd", projectDir, "dispatch-parent", branch],
      {encoding: "utf8", stdio: ["ignore","pipe","pipe"]}))
    if (route.base !== base ||
        (route.taskParent !== null && (typeof route.taskParent !== "string" || !route.taskParent)))
      throw new BranchRulesError("Некорректный ответ dispatch-parent")
    return (route.taskParent ?? undefined) as string | undefined
  } catch (error) {
    throw new BranchRulesError(`Не удалось проверить маршрут ${branch}: ${String(error)}`)
  }
}

export function isDeliveryTask(projectDir: string, branch: string, pluginRoot = PLUGIN_ROOT) {
  if (!branch) return false
  try {
    const {rules, fromProject} = loadRules(projectDir, pluginRoot)
    return !!(fromProject && rules.delivery && deliveryParent(projectDir, branch, rules.delivery.base, pluginRoot))
  } catch {
    // Unknown routes never qualify for reusing a successful check.
    return false
  }
}

export function dispatchForLocation(input: DispatchInput) {
  if (!guardsOff(input.projectDir)) return planDispatch(input)
  const feature = input.feature || undefined
  const branch = input.branch || (feature ? `feature/${feature}` : undefined)
  return {feature, branch, worktree: slug(branch ?? input.agent) + "-" + (input.now ?? Date.now()),
    base:undefined, taskParent:undefined, rules:undefined}
}

/** Ветка и дерево до создания: неверное имя — BranchRulesError. */
export function planDispatch(input: DispatchInput): DispatchPlan {
  const loaded = loadRules(input.projectDir, input.pluginRoot)
  const { rules } = loaded

  let feature = String(input.feature ?? "").trim() || undefined
  if (feature !== undefined) {
    const template = rules.branches.feature
    if (template?.endsWith("/<key>")) {
      const prefix = template.slice(0, -"<key>".length)
      if (feature.startsWith(prefix)) feature = feature.slice(prefix.length)
    }
    if (!feature || !new RegExp(`^(?:${rules.key})$`).test(feature)) {
      throw new BranchRulesError(
        `feature '${String(input.feature)}' не ключ задачи: ожидается ${rules.key}`
        + " (без пробелов и слэшей).",
      )
    }
  }

  const given = String(input.branch ?? "").trim() || undefined
  let branch: string | undefined
  if (given !== undefined) {
    if (!matchBranch(rules, given).ok) throw new BranchRulesError(branchError(loaded, given))
    branch = given
  } else if (feature !== undefined) {
    const template = rules.branches.feature
    if (!template || !template.includes("<key>")) {
      throw new BranchRulesError(
        `в правилах (${loaded.path}) нет вида ветки feature с <key> — `
        + `есть: ${expectedBranches(rules).join(", ")}`,
      )
    }
    branch = template.replace(/<key>/g, feature)
    if (!matchBranch(rules, branch).ok) throw new BranchRulesError(branchError(loaded, branch))
  }

  // `feature/<key>` → `feature-<key>`: имя дерева — та же ветка без слэша.
  const worktree = branch
    ? branch.replaceAll("/", "-")
    : `muagba-${slug(input.agent) || "agent"}-${input.now ?? Date.now()}`
  const matched = matchWorktree(rules, worktree)
  if (!matched.ok) {
    throw new BranchRulesError(
      `имя дерева '${worktree}' не соответствует правилам (${loaded.path}).\n`
      + `Ожидается один из шаблонов: ${worktreePatterns(rules).join(", ")}`,
    )
  }
  let base: string | undefined
  let taskParent: string | undefined
  if (loaded.fromProject && rules.delivery && branch) {
    if (given && given !== input.branch)
      throw new BranchRulesError("Ожидается приёмник или локальная ветка задачи")
    taskParent = deliveryParent(input.projectDir, branch, rules.delivery.base, input.pluginRoot)
    const parent = taskParent ?? rules.delivery.base
    const git = (...args: string[]) => execFileSync("git", ["-C", input.projectDir, ...args],
      {encoding: "utf8", stdio: ["ignore","pipe","pipe"]}).trim()
    if (taskParent && git("branch", "--show-current") !== parent)
      throw new BranchRulesError(`Запускай задачу из ${parent}`)
    base = git("rev-parse", "--verify", `refs/heads/${parent}^{commit}`)
  }
  return { feature, branch, worktree, rules: loaded, base, taskParent }
}
