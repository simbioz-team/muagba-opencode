import {execFileSync} from "node:child_process"
import {createHash} from "node:crypto"

// The owner supplies the digest in the canonical policy. HEAD is only
// evidence that the file belongs to this checkout, never a trust anchor.
export function pinnedWorktreeCheck(main:string, cwd:string, launcher:string, pin:string) {
  if (cwd === main) return false
  const git = (directory:string, ...args:string[]) =>
    execFileSync("git",["--no-replace-objects","-C",directory,...args],
      {timeout:3000,stdio:["ignore","pipe","ignore"]})
  try {
    const records = git(main,"worktree","list","--porcelain","-z").toString().split("\0\0")
    const record = records.find(row => row.startsWith(`worktree ${cwd}\0`) && !row.includes("\0prunable"))
    const head = record?.split("\0").find(field=>field.startsWith("HEAD "))?.slice(5)
    if (!head || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return false
    const path = launcher.slice(2)
    const entry = git(main,"ls-tree",head,"--",path).toString()
    if (!/^100(?:644|755) blob /.test(entry)) return false
    const bytes = git(main,"cat-file","blob",`${head}:${path}`)
    // A pin for a wrapper cannot authorize a different delegated script.
    return !bytes.includes(".claude/check.sh") && createHash("sha256").update(bytes).digest("hex") === pin
  } catch {
    return false
  }
}
