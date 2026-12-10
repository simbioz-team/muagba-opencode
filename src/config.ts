import { existsSync } from "node:fs"
import { join } from "node:path"

export const PLUGIN_ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

export function agentDir(root: string): string {
  return existsSync(join(root, ".opencode")) ? join(root, ".opencode") : join(root, ".claude")
}

export function projectConfig(root: string): string {
  return join(agentDir(root), "opencode.jsonc")
}

export function guardsOff(root: string): boolean {
  return existsSync(join(agentDir(root), "muagba-guards-off"))
}

export function hasLogs(root: string): boolean {
  return existsSync(join(agentDir(root), "logs"))
}
