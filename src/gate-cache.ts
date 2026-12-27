import {execFileSync} from "node:child_process"
import {createHash} from "node:crypto"
import {lstatSync, realpathSync, statSync} from "node:fs"
import {join} from "node:path"
import {setImmediate} from "node:timers/promises"
import {agentDir} from "./config.ts"
import {treeState, type GateResult} from "./gate.ts"

type Event = "Stop" | "SubagentStop"

// Only reuse clean checkouts. Include ignored inputs (installations, local
// configuration) but not the plugin's own reports. Nothing persists across hosts.
async function snapshot(root: string, event: Event, timeout: number) {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args],
    {stdio:["ignore","pipe","ignore"], maxBuffer: 8 * 1024 * 1024})
  try {
    if (process.env.MUAGBA_GATE_CHANGED) return // caller-owned path list outside the checkout
    const state = treeState(root)
    if (state.dirty || !lstatSync(join(agentDir(root),"check.sh")).isFile()) return
    const digest = createHash("sha256")
    digest.update(JSON.stringify([realpathSync(root), state.head, event, timeout,
      Object.entries(process.env).sort(([a],[b]) => a.localeCompare(b))]))
    digest.update(git("rev-parse","--abbrev-ref","HEAD"))
    digest.update(git("for-each-ref","--format=%(refname) %(objectname)"))
    // Without --exclude-standard this includes ignored files as well.
    const names = git("ls-files","-z","--cached","--others","--",
      ":(exclude,top).muagba/runtime/**",":(exclude,top).opencode/logs/**",":(exclude,top).claude/logs/**")
    digest.update(names)
    const files = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(names).split("\0")
    for (let i=0; i<files.length-1; i++) {
      if (i && i%256 === 0) await setImmediate()
      const path = join(root,files[i]!)
      let stat = lstatSync(path,{bigint:true})
      if (stat.isSymbolicLink()) {
        digest.update(`${stat.ino}:${stat.ctimeNs}\0`)
        stat = statSync(path,{bigint:true})
      }
      if (!stat.isFile()) return
      digest.update(`${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}\0`)
    }
    const end = treeState(root)
    if (end.dirty || end.head !== state.head) return
    return digest.digest("hex")
  } catch {
    // Missing files, unsupported names and incomplete Git output are cache misses.
    return
  }
}

/** One most recent success per checkout. A late completion cannot replace a newer result. */
export function gateCache() {
  const entries = new Map<string,{key?:string}>()
  return async (root:string,event:Event,timeout:number,always:boolean,run:()=>Promise<GateResult>) => {
    const previous = entries.get(root)
    const current: {key?:string} = {}
    entries.set(root,current)
    const before = await snapshot(root,event,timeout)
    if (!always && before && previous?.key === before && entries.get(root) === current) {
      current.key = before
      return {cached:true as const,key:before}
    }
    const result = await run()
    if (before && result.ok && !result.skipped && !result.timedOut && result.code === 0) {
      if (entries.get(root) !== current || await snapshot(root,event,timeout) !== before ||
          entries.get(root) !== current) {
        return {cached:false as const,result:{...result,ok:false,skipped:true,output:"Состояние проверки изменилось"}}
      }
      current.key = before
    }
    return {cached:false as const,result}
  }
}
