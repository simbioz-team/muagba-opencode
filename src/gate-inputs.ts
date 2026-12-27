import {execFileSync} from "node:child_process"
import {createHash} from "node:crypto"
import {lstatSync, realpathSync, statSync} from "node:fs"
import {join, relative, sep} from "node:path"
import {agentDir} from "./config.ts"
import {treeState} from "./gate.ts"

// Compare the local inputs of a managed run before and after the command.
// This does not make an arbitrary command eligible for reuse on a later run.
export function gateInputs(root: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args],
    {stdio:["ignore","pipe","ignore"], maxBuffer: 8 * 1024 * 1024})
  try {
    const state = treeState(root)
    if (state.dirty || !statSync(join(agentDir(root),"check.sh")).isFile()) return
    const realRoot = realpathSync(root)
    const digest = createHash("sha256")
    digest.update(JSON.stringify([realRoot, state.head,
      Object.entries(process.env).sort(([a],[b]) => a.localeCompare(b))]))
    digest.update(git("rev-parse","--abbrev-ref","HEAD"))
    digest.update(git("for-each-ref","--format=%(refname) %(objectname)"))
    digest.update(git("config","--null","--list","--includes"))
    // Without --exclude-standard this includes ignored files as well.
    const names = git("ls-files","-z","--cached","--others","--",
      ":(exclude,top).muagba/runtime/**",":(exclude,top).opencode/logs/**",":(exclude,top).claude/logs/**",
      ":(exclude,top,glob)**/.pytest_cache/**",":(exclude,top,glob)**/__pycache__/**")
    const files = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(names).split("\0")
    files.pop() // NUL after the last Git path
    for (const name of files) {
      const path = join(root,name)
      let stat = lstatSync(path,{bigint:true})
      digest.update(`${name}\0`)
      if (stat.isSymbolicLink()) {
        digest.update(`${stat.ino}:${stat.ctimeNs}\0`)
        stat = statSync(path,{bigint:true})
        if (stat.isDirectory()) {
          // Git lists the files under the real directory once, without the alias.
          const target = relative(realRoot,realpathSync(path))
          if (target === ".." || target.startsWith(`..${sep}`) || target.startsWith(sep)) return
          digest.update(`${target}\0${stat.dev}:${stat.ino}:${stat.mode}\0`)
          continue
        }
      }
      if (!stat.isFile()) return
      digest.update(`${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}\0`)
    }
    const end = treeState(root)
    if (end.dirty || end.head !== state.head) return
    return digest.digest("hex")
  } catch {
    // Incomplete snapshots cannot confirm that local inputs stayed unchanged.
    return
  }
}
