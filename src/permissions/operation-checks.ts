import { join } from "node:path"
import { claudeToolInput, runScript } from "../adapter.ts"
import { existsSync } from "node:fs"
import { loadRules } from "../branches.ts"
import { rx } from "./legacy/settings.ts"
import { tools } from "./project-defaults.ts"

// Keep the shipped command and protected-path checks under the V2 admission
// decision. No script may turn an ask or a deny into a grant.
export function operationChecks(pluginRoot: string, root: string) {
  async function check(script: string, cwd: string, input: Record<string,string>) {
    const result = await runScript(join(pluginRoot,"scripts",script), {
      cwd, input:JSON.stringify({tool_name:input.command ? "Bash" : "Edit",tool_input:input,cwd}),
      env:{MUAGBA_PROJECT_DIR:root,MUAGBA_PLUGIN_ROOT:pluginRoot}, timeoutMs:15_000,
    })
    if (result.timedOut || result.code !== 0) throw Error(result.stderr.trim() || `MUAGBA: ${script}`)
    if (!result.stdout.trim()) return false
    let output
    try { output = JSON.parse(result.stdout)?.hookSpecificOutput }
    catch { throw Error(`MUAGBA: некорректный JSON от ${script}`) }
    if (output?.hookEventName !== "PreToolUse" || output.permissionDecision !== "ask" ||
        typeof output.permissionDecisionReason !== "string" || !output.permissionDecisionReason.trim())
      throw Error(`MUAGBA: неизвестный ответ ${script}`)
    return output.permissionDecisionReason as string
  }
  return {
    async shell(command: string, cwd: string, child: () => Promise<boolean>) {
      if (rx.delivery.test(command) && existsSync(join(root,".opencode/branch-rules.json")) &&
          loadRules(root).rules.delivery && await child())
        throw Error("Публикацией и интеграцией управляет координатор")
      const ask = await check("guard-bash.sh",cwd,{command})
      return await check("branch_guard.sh",root,{command}) || ask
    },
    async file(path: string) {
      if (await check("protect-paths.sh",root,{file_path:path})) throw Error("MUAGBA: защищённый файл")
    },
    async after(event:any) {
      if (event.tool !== "shell" && !tools.writes.includes(event.tool)) return
      const result = await runScript(join(pluginRoot,"scripts/frame_lock.py"), {
        cwd:root, args:["guard"], input:JSON.stringify(claudeToolInput(event.tool,event.input ?? {})),
        env:{MUAGBA_PROJECT_DIR:root,MUAGBA_PLUGIN_ROOT:pluginRoot}, timeoutMs:15_000,
      })
      const message = result.stdout.trim()
      if (!message || event.status !== "completed") return
      const content = event.result?.content
      if (Array.isArray(content)) content.push({type:"text",text:message})
      else if (typeof content === "string") event.result.content = `${content}\n${message}`
    },
  }
}
