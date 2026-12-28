import { join } from "node:path"
import { runScript } from "../adapter.ts"
import type { Change } from "../configuration/update-store.ts"

export type FramePlan = {
  changes: Change[]
  conflicts: { path: string; reason: string }[]
  delivery?: string
  details?: Record<string,string[]>
}

export async function planFrame(root: string, pluginRoot: string): Promise<FramePlan> {
  const result = await runScript(join(pluginRoot, "scripts", "template_sync.py"), {
    cwd: root,
    args: ["--plan-json"],
    input: JSON.stringify({ cwd: root }),
    timeoutMs: 30_000,
  })
  if (result.code !== 0 || result.timedOut)
    return { changes: [], conflicts: [{ path: ".opencode/muagba-sync.json", reason: "не удалось сверить файлы каркаса" }] }
  const output = JSON.parse(result.stdout) as {
    changes: Change[]; conflicts: string[]; delivery?:string; details?: Record<string,string[]>
  }
  return {
    changes: output.changes,
    delivery: output.delivery,
    details: output.details,
    conflicts: output.conflicts.map(message => {
      const [path, reason] = message.split(" — ", 2)
      return { path, reason }
    }),
  }
}
