import { execFile } from "node:child_process"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const script = fileURLToPath(new URL("../../scripts/worktree_include.py", import.meta.url))

export async function prepareWorktreeEnv(directory: string, coordinator = directory) {
  if (!lstatSync(join(directory, ".git"), { throwIfNoEntry: false })?.isFile() ||
      lstatSync(join(directory, ".env"), { throwIfNoEntry: false })) return
  try {
    await promisify(execFile)("python3", ["-I", script, "env", directory, coordinator], { timeout: 20000 })
  } catch {
    throw new Error("MUAGBA: не удалось подготовить .env рабочего дерева. Проверьте права и доступность Git и Python.")
  }
}
