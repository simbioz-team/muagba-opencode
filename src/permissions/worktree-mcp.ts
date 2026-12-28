import {execFileSync} from "node:child_process"
import {createHash} from "node:crypto"
import {lstatSync,readFileSync,realpathSync} from "node:fs"
import {isAbsolute,join} from "node:path"
import type {Plugin} from "@opencode/plugin"
import {permissionDocument} from "../permissions-config.ts"
import {installedPolicyDir,mcpIdentity,mcpRestriction} from "./connection-rules.ts"
import {readSafe} from "../configuration/update-store.ts"
import {parseConfiguration,validateConfiguration} from "../configuration/index.ts"
import schema from "./connection-rules.schema.json" with {type:"json"}

type Editor = Parameters<Parameters<Plugin.Context["mcp"]["transform"]>[0]>[0]

function declared(root:string) {
  const servers = new Map<string,unknown>()
  for (const dir of ["",".opencode"]) for (const file of ["opencode.json","opencode.jsonc"]) {
    const path = join(root,dir,file)
    const stat = lstatSync(path,{throwIfNoEntry:false})
    if (!stat) continue
    if (!stat.isFile() || realpathSync(path)!==path) throw new Error("unsafe config")
    const {value} = permissionDocument(readFileSync(path,"utf8"))
    const mcp = value.mcp as {servers?:Record<string,unknown>} | undefined
    for (const [name,config] of Object.entries(mcp?.servers ?? mcp ?? {}))
      servers.set(name,servers.has(name) ? undefined : config)
  }
  return servers
}

// A checkout alone cannot opt into launching another command. The pin must
// also be present in the user's private, previously approved update state.
export function inheritWorktreeMcp(editor:Editor, root:string, main:string) {
  if (root===main) return
  try {
    const saved = readSafe(main,"@state")
    if (!saved) return
    const files = JSON.parse(saved)?.revision?.files
    if (!files || realpathSync(root)!==root) return
    const records = execFileSync("git",["-C",main,"worktree","list","--porcelain","-z"],
      {encoding:"utf8",timeout:3000,stdio:["ignore","pipe","ignore"]}).split("\0\0")
    if (!records.some(r=>r.startsWith(`worktree ${root}\0`) && !r.includes("\0prunable"))) return
    const local = declared(root)
    for (const [name,value] of declared(main)) {
      if (!/^[\w-][\w.-]*$/.test(name) || local.has(name) || mcpRestriction(name,true)) continue
      const current = editor.get(name)
      if (!current || current.disabled || current.type!=="local") continue
      const config = value as {type?:string;command?:unknown;codemode?:boolean;disabled?:boolean}
      if (config?.type!=="local" || config.disabled || !Array.isArray(config.command) ||
          Object.keys(config).some(k=>!["type","command","codemode","disabled"].includes(k))) continue
      const command = config.command
      if (!command.length || !command.every(s=>typeof s==="string" && !/[{}\r\n\0]/.test(s)) ||
          (config.codemode!==undefined && typeof config.codemode!=="boolean")) continue
      // Only external launchers. Never reinterpret a project-relative script
      // under a different cwd, nor copy credentials or environment from Git.
      const index = command[0]==="python3" && command[1]==="-I" ? 2 : 0
      const launcher = command[index]
      if (command.length>index+1 && (command.length!==index+2 || command[index+1]!==name)) continue
      if (!launcher || !isAbsolute(launcher) || realpathSync(launcher)!==launcher ||
          launcher.startsWith(main+"/") || launcher.startsWith(root+"/") || !lstatSync(launcher).isFile()) continue
      const codemode=config.codemode ?? current.codemode
      const candidate = {type:"local" as const,command,...codemode===undefined ? {} : {codemode}}
      const identity = mcpIdentity(main,candidate)
      if (!identity || identity!==mcpIdentity(root,candidate) || identity===mcpIdentity(root,current)) continue
      const path = `${installedPolicyDir}/mcp/${name}.yaml`
      const text = readSafe(main,path)
      if (!text || createHash("sha256").update(text).digest("hex")!==files[`mcp/${name}`]) continue
      const pin = parseConfiguration(text,path)
      validateConfiguration(pin,schema,path)
      if (pin.identity!==identity || Object.keys(pin).some(k=>!["version","identity"].includes(k))) continue
      editor.set(name,candidate)
    }
  } catch {
    // Keep the actual Location configuration and its normal identity check.
    return
  }
}
