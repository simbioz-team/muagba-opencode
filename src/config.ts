import { execFileSync } from "node:child_process"
import { existsSync, watch } from "node:fs"
import { basename, dirname, join } from "node:path"

export const PLUGIN_ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

export function agentDir(root: string): string {
  return existsSync(join(root, ".opencode")) ? join(root, ".opencode") : join(root, ".claude")
}

export function projectConfig(root: string): string {
  return join(agentDir(root), "opencode.jsonc")
}

function guardMarker(root: string): string {
  try {
    const common = execFileSync(
      "git",
      ["-C", root, "rev-parse", "--path-format=absolute", "--git-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim()
    if (common) return join(common, "muagba-guards-off")
  } catch {
    // Not a git repository; fall back to the project directory.
  }
  return join(root, ".opencode", "muagba-guards-off")
}

export function guardsOff(root: string): boolean {
  return existsSync(guardMarker(root))
}

// OpenCode caches transformed agent permissions independently of hook calls.
export function watchGuards(root: string, reload: () => Promise<void>, signal: AbortSignal) {
  const marker = guardMarker(root)
  let disabled = existsSync(marker)
  const watcher = watch(existsSync(dirname(marker)) ? dirname(marker) : root, {persistent:false}, (_, name) => {
    if (name && name !== basename(marker) && name !== ".opencode") return
    const next = existsSync(marker)
    if (disabled === next) return
    disabled = next
    void reload().catch(error => console.error("MUAGBA: /reload", error))
  })
  watcher.on("error", error => console.error("MUAGBA: /reload", error))
  signal.addEventListener("abort", () => watcher.close(), {once:true})
}

// Wrap the entire chain, including the layered monitor. Leave OpenCode's
// original decision untouched when the owner disabled this worktree.
export function whenGuarded<T>(root: string, hook: (event: T) => unknown) {
  return async (event: T) => {
    if (!guardsOff(root)) await hook(event)
  }
}

export function hasLogs(root: string): boolean {
  return existsSync(join(agentDir(root), "logs"))
}
