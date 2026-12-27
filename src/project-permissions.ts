import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { ruleMatches } from "./night.ts"
import { fallback as projectFallback } from "./permissions/project-defaults.ts"

// A broad confirmation rule is not an exception to a matching prohibition.
const effects = ["deny", "ask", "allow"] as const
type Effect = typeof effects[number]
export type ProjectPermissions = Record<Effect, string[]> & { version: 2 }

export function readPolicyFile(file: string): unknown {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || realpathSync(file) !== file) throw new Error(`Not a regular policy file: ${file}`)
  return JSON.parse(readFileSync(file, "utf8"))
}

export function parseProjectPermissions(value: unknown): ProjectPermissions | undefined {
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 2) return
  const config = value as Record<string, unknown>
  const policy: ProjectPermissions = { version: 2, allow: [], ask: [], deny: [] }
  for (const key of Object.keys(config)) {
    if (key !== "version" && !effects.some(effect => effect === key)) throw new Error(`Unknown permission field: ${key}`)
  }
  for (const effect of effects) {
    const patterns = config[effect]
    if (!Array.isArray(patterns) || patterns.some(pattern =>
        typeof pattern !== "string" || !pattern.trim() || pattern !== pattern.trim() || /[\u0000-\u001f]/.test(pattern)))
      throw new Error(`${effect}: expected a list of non-empty patterns`)
    policy[effect] = patterns
  }
  return policy
}

export function projectRuleEffect(policy: ProjectPermissions, tool: string, command?: string) {
  const subject = command ?? tool
  const qualified = `${tool}:${command ?? "*"}`
  return effects.find(effect => policy[effect].some(pattern =>
    ruleMatches(pattern, subject) || ruleMatches(pattern, qualified) ||
    (pattern.endsWith(" *") && (pattern.slice(0, -2) === subject || pattern.slice(0, -2) === qualified))))
}

export function projectEffect(policy: ProjectPermissions, tool: string, command?: string, fallback: Effect = projectFallback.unmatched) {
  return projectRuleEffect(policy, tool, command) ?? fallback
}

export function isInside(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

// Keep the unresolved suffix for writes and reject broken symlinks.
export function canonicalPath(path: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat) return realpathSync.native(path)
  const parent = dirname(path)
  if (parent === path) throw new Error(`Cannot resolve ${path}`)
  return join(canonicalPath(parent), relative(parent, path))
}

export function scopedPath(root: string, input: unknown): string {
  if (typeof input !== "string" || !input || input.includes("\0")) throw new Error("Missing file path")
  const path = resolve(root, input)
  if (!isInside(root, path)) throw new Error("Path outside the assigned directory")
  const target = canonicalPath(path)
  const original = isAbsolute(input) ? input : `${root}/${input}`
  if (!isInside(root, target) || canonicalPath(original) !== target)
    throw new Error("Path outside the assigned directory or ambiguous symlink")
  return target
}

export const protectedPathFile = ".opencode/protected_path.json"
export const permissionsFile = ".opencode/permissions.json"

export function protectedPaths(root: string, policyRoot = root): string[] {
  const list = readPolicyFile(join(policyRoot, protectedPathFile))
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error(`${protectedPathFile}: expected an array of relative paths`)
  return list.map((name: unknown) => {
    if (typeof name !== "string" || isAbsolute(name) ||
        name.split("/").some(part => !part || part === "." || part === "..") ||
        /[\u0000-\u001f\\]/.test(name)) throw new Error(`Invalid protected path in ${protectedPathFile}`)
    const path = scopedPath(root, name)
    if (path !== join(root, name)) throw new Error(`Protected path must not use a symlink: ${name}`)
    return path
  })
}

type FileOperation = { kind: "edit" | "delete" | "move"; path: string; to?: string }

export function fileOperations(tool: string, input: { path?: string; filePath?: string; patchText?: string }) {
  if (tool !== "patch") return [{ kind: "edit", path: input.path ?? input.filePath ?? "" }] satisfies FileOperation[]
  return patchOperations(input.patchText)
}

function patchOperations(input: unknown): FileOperation[] {
  if (typeof input !== "string") throw new Error("Missing patch")
  const operations: FileOperation[] = []
  for (const line of input.split(/\r?\n/)) {
    const change = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line)
    if (change) operations.push({ kind: change[1] === "Delete" ? "delete" : "edit", path: change[2] })
    const move = /^\*\*\* Move to: (.+)$/.exec(line)
    if (move) {
      const current = operations.at(-1)
      if (!current || current.kind !== "edit") throw new Error("Unexpected patch move")
      current.kind = "move"
      current.to = move[1]
    }
  }
  if (!operations.length) throw new Error("No patch paths")
  return operations
}

export function userFileInstruction(root: string, text: string): FileOperation | undefined {
  const match = /^Разрешаю (изменить|удалить|переместить): ([^\r\n]+)$/.exec(text.trim())
  if (!match) return
  const [path, to, ...extra] = match[2].split(" -> ")
  if (extra.length || (match[1] === "переместить") !== (to !== undefined)) return
  const kind = match[1] === "изменить" ? "edit" : match[1] === "удалить" ? "delete" : "move"
  return { kind, path: scopedPath(root, path), ...(to === undefined ? {} : { to: scopedPath(root, to) }) }
}
