import { join, resolve } from "node:path"
import { whenGuarded } from "../config.ts"
import { literalProgram } from "./decision.ts"

// Only a standalone switch may use the plugin's fixed entry point.
export function guardCommand(command: unknown) {
  return typeof command === "string" &&
    /^(?:(?:bash[ \t]+)?(?:\.\/)?\.opencode\/)?guards[ \t]+(?:off|on)$/.test(command.trim())
}

export function guardShell(event: any, root: string, pluginRoot: string) {
  if (!guardCommand(event.command) || event.cwd !== root) return false
  event.shell = join(pluginRoot, "scripts", "guards_switch.py")
  return true
}

function control(event: any) {
  return event.tool === "shell" && guardCommand(event.input?.command) ||
    event.action === "shell" && event.resources?.length === 1 && guardCommand(event.resources[0])
}

// Only the quoted search term can contain command-like text. No options,
// substitutions or pipeline stages other than numeric head/tail/cut.
export function literalSearch(command: string) {
  return /^rg(?: -n)? '([^'\r\n]*)'(?: [\w./*][\w./{},*-]*)+(?: \| (?:head|tail|cut) -[\dc-]+)*$/.exec(command)?.[1]
}

// A wrapper must not turn a switch into an unattended operation when off.
// Only exact standalone commands get the dedicated shell and policy path.
function requestsSwitch(event: any) {
  let command = event.tool === "shell" ? event.input?.command :
    event.action === "shell" && event.resources?.length === 1 ? event.resources[0] : undefined
  // A single quoted commit message is data. Keep checking wrappers,
  // substitutions and every command with a non-literal tail.
  if (typeof command === "string" &&
      /^git commit -m '[^'\r\n]*' --(?: [\w./-]+)+$/.test(command)) return false
  if (typeof command === "string" && literalSearch(command)?.startsWith("-") === false &&
      !command.slice(command.lastIndexOf("'") + 1).includes("*"))
    return false
  // Ignore only a diagnostic label before a membership test in literal stdin.
  if (typeof command === "string" && literalProgram(command)?.[0].endsWith("python3 -"))
    command = command.replace(/(['"])guards (?:off|on) marker\1(?=,\s*(['"])[\w-]+\2\s+in\s+\w+\s*\))/g, "''")
  return typeof command === "string" && (guardCommand(command) ||
    /(?:\bguards|guards_switch\.py)["']?\s+["']?(?:on|off)\b/.test(command))
}

export function policyHook(root: string, hook: (event: any) => unknown) {
  const guarded = whenGuarded(root, hook)
  return (event: any) => control(event) ? undefined : guarded(event)
}

export async function registerGuardControl(ctx: any, root: string) {
  const key = (session: string, source: any) => JSON.stringify([session, source.messageID, source.id])
  const approved = new Map<string, string>()
  await ctx.permission.hook("evaluate", (event: any) => {
    if (event.effect === "deny" || !requestsSwitch(event)) return
    const call = event.source && key(event.sessionID, event.source)
    if (call && approved.get(call) === event.resources[0]) {
      approved.delete(call)
      event.effect = "allow"
      return
    }
    event.effect = "ask"
    event.message = `Изменить ограничения MUAGBA в ${root}?`
  })
  await ctx.tool.hook("execute.before", async (event: any) => {
    if (!requestsSwitch(event)) return
    const {sessionID, agent, messageID, id, input} = event
    if (resolve(root, input.workdir ?? ".") !== root) throw new Error("MUAGBA: запускайте guards из корня дерева")
    const call = key(sessionID, event)
    approved.delete(call)
    await ctx.permission.assert({sessionID, agent, action:"shell", resources:[input.command],
      source:{type:"tool", messageID, id}, save:[], metadata:{cwd:root, required:true}})
    approved.set(call, input.command)
  })
  await ctx.tool.hook("execute.after", (event: any) => {
    approved.delete(key(event.sessionID, event))
  })
}
