import { existsSync, readFileSync } from "node:fs"

// Правила ночи читаются из base.json плагина и настроек проекта. В базовом
// файле они записаны без обёртки (`git push --force*`), проектные настройки
// могли прийти из Claude-версии (`Bash(git push *)`) — обёртку снимаем.
export function bashPattern(rule: unknown): string {
  const value = String(rule)
  return value.startsWith("Bash(") && value.endsWith(")") ? value.slice(5, -1) : value
}

export function denyRules(files: string[]): string[] {
  const patterns: string[] = []
  for (const file of files) {
    if (!existsSync(file)) continue
    try {
      const data: any = JSON.parse(readFileSync(file, "utf8"))
      for (const item of data?.permissions?.deny ?? []) patterns.push(bashPattern(item))
    } catch {
      // Нет файла, битый JSON или чужая схема — правило не добавляется.
    }
  }
  return patterns
}

// `*` — единственный знак шаблона; всё остальное сравнивается буквально,
// поэтому регулярное выражение собирается из экранированной строки.
export function ruleMatches(pattern: string, resource: string): boolean {
  const source = "^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*") + "$"
  return new RegExp(source).test(resource) || resource.includes(pattern)
}

// Возвращает сработавшее правило или null. Ночью deny сильнее любого ask:
// правило из base.json действует, даже если проект просит подтверждение.
export function nightDenied(resources: string[], action: string, files: string[]): string | null {
  if (action !== "shell") return null
  const patterns = denyRules(files)
  for (const resource of resources) {
    for (const pattern of patterns) {
      if (ruleMatches(pattern, resource)) return pattern
    }
  }
  return null
}
