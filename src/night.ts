import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { agentDir } from "./config.ts"

export function nightPolicyFiles(pluginRoot: string, main: string, root: string): string[] {
  return [...new Set([join(pluginRoot, "night/base.json"),
    join(agentDir(main), "night/settings.json"), join(agentDir(root), "night/settings.json")])]
}

// Правила ночи читаются из base.json плагина и настроек проекта. В базовом
// файле они записаны без обёртки (`git push --force*`), проектные настройки
// могли прийти из Claude-версии (`Bash(git push *)`) — обёртку снимаем.
export function bashPattern(rule: unknown): string {
  const value = String(rule)
  return value.startsWith("Bash(") && value.endsWith(")") ? value.slice(5, -1) : value
}

export function denyRules(files: string[]): string[] {
  const patterns: string[] = []
  let invalid = false
  for (const file of files) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"))
      const deny = data?.permissions?.deny
      if (!Array.isArray(deny) || !deny.every(item => typeof item === "string" && bashPattern(item).trim())) {
        invalid = true
        continue
      }
      for (const item of deny) patterns.push(bashPattern(item))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") invalid = true
    }
  }
  // Сохраняем конкретную причину там, где известен запрет из второго файла.
  if (invalid) patterns.push("*")
  return patterns
}

// `*` — единственный знак шаблона; всё остальное сравнивается буквально,
// поэтому регулярное выражение собирается из экранированной строки.
export function ruleMatches(pattern: string, resource: string): boolean {
  const source = "^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*") + "$"
  return new RegExp(source, "s").test(resource)
}

// Разрешения не являются шаблонами. Подготовка может перечислить простые
// команды, но не подстановки, перенаправления или glob.
const simpleCommand = /^[\p{L}\p{N}_.:/@%+=,-]+(?: +[\p{L}\p{N}_.:/@%+=,-]+)*$/u
const roleName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value)

type Approval = { action: string; resource: string; role: string }

function command(item: unknown, role: unknown): Approval | null {
  // Старый Bash(...) относится только к shell и только к явно указанной роли.
  if (typeof item === "string") item = { action: "shell", resource: bashPattern(item), role }
  if (!item || typeof item !== "object" || Object.keys(item).length !== 3) return null
  const rule = item as Approval
  if (!roleName(rule.role) || typeof rule.action !== "string" || !/^[\w.-]+$/.test(rule.action) ||
      typeof rule.resource !== "string" || !rule.resource.trim() || /[*?\x00-\x1f]/.test(rule.resource)) return null
  if (rule.action === "shell" && !simpleCommand.test(rule.resource)) return null
  return rule
}

export function nightAllowed(action: string, resources: string[], file: string, role?: string): boolean {
  if (!roleName(role) || !Array.isArray(resources) || !resources.length) return false
  try {
    // Явный путь заменяет, а не дополняет соседний approved.json. Сверяем
    // те же байты, которые разбираем: агент не может дописать себе разрешение.
    const bytes = readFileSync(process.env.MUAGBA_NIGHT_APPROVED ?? file)
    const hash = process.env.MUAGBA_NIGHT_SHA256
    if (hash !== undefined && createHash("sha256").update(bytes).digest("hex") !== hash) return false
    const data = JSON.parse(bytes.toString("utf8"))
    // После полуночи продолжает действовать только снимок запущенной ночи.
    const start = hash && process.env.MUAGBA_NIGHT_START ? new Date(process.env.MUAGBA_NIGHT_START) : new Date()
    if (!Number.isFinite(start.getTime()) || data.date !== start.toLocaleDateString("sv-SE") ||
        !Array.isArray(data.allow_commands) || (data.role !== undefined && !roleName(data.role))) return false
    // allow_rules — пояснения человеку, а не исполняемые разрешения.
    for (const key of ["tasks", "allow_rules", "dangerous", "deferred", "instead"]) {
      if (data[key] !== undefined && (!Array.isArray(data[key]) ||
          !data[key].every((item: unknown) => typeof item === "string" && item.trim()))) return false
    }
    const rules: (Approval | null)[] = data.allow_commands.map((item: unknown) => command(item, data.role))
    if (rules.some(rule => !rule)) return false
    return resources.every(resource => {
      if (typeof resource !== "string" || !resource) return false
      const parts = action === "shell" ? resource.split(/ *(?:&&|\|\||;) */) : [resource]
      return parts.every(part => rules.some(rule =>
        rule?.action === action && rule.role === role && rule.resource === part))
    })
  } catch {
    return false
  }
}

// Возвращает сработавшее правило или null. Ночью deny сильнее любого ask:
// правило из base.json действует, даже если проект просит подтверждение.
export function nightDenied(resources: string[], action: string, files: string[]): string | null {
  if (action !== "shell") return null
  const patterns = denyRules(files)
  for (const resource of resources) {
    for (const part of [resource, ...resource.split(/[;&|\r\n]+/).map(s => s.trim())]) {
      for (const pattern of patterns) {
        if (ruleMatches(pattern, part)) return pattern
      }
    }
  }
  return null
}
