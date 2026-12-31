import { execFile } from "node:child_process"
import { lstatSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const script = fileURLToPath(new URL("../../scripts/worktree_include.py", import.meta.url))

export async function prepareWorktreeEnv(directory: string, coordinator = directory) {
  let tree = resolve(directory)
  while (true) {
    const marker = lstatSync(join(tree, ".git"), { throwIfNoEntry: false })
    if (marker) {
      if (!marker.isFile() || lstatSync(join(tree, ".env"), { throwIfNoEntry: false })) return
      break
    }
    if (dirname(tree) === tree) return
    tree = dirname(tree)
  }
  try {
    await promisify(execFile)("python3", ["-I", script, "env", directory, coordinator], { timeout: 20000 })
  } catch {
    throw new Error("MUAGBA: не удалось подготовить .env рабочего дерева. Проверьте права и доступность Git и Python.")
  }
}
