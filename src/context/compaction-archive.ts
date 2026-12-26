import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { compactionDirectory } from "../shared/runtime-paths.ts"

export function archiveCompaction(cwd: string, sessionID: string, eventID: string, text: string) {
  if (!text.trim() || !/^[\w-]+$/.test(sessionID) || !/^[\w-]+$/.test(eventID)) return
  const directory = compactionDirectory(cwd)
  if (!directory) return
  mkdirSync(directory, {recursive: true, mode: 0o700})
  const draft = join(directory, `.compaction-${randomUUID()}.tmp`)
  writeFileSync(draft, text + "\n", {flag: "wx", mode: 0o600})
  try {
    // Two subscribers may see the same durable event; never replace the first copy.
    linkSync(draft, join(directory, `${sessionID}-${eventID}.md`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  } finally {
    unlinkSync(draft)
  }
}
