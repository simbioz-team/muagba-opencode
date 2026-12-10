import { existsSync } from "node:fs"
import { join } from "node:path"
import { agentDir } from "./config"
import { runScript } from "./adapter"

export interface GateResult {
  ok: boolean
  output: string
  durationMs: number
  timedOut: boolean
}

/** Run the project's single check command, as the Claude Stop hook did. */
export async function runGate(
  root: string,
  event: "Stop" | "SubagentStop",
  timeoutMs = 1_500_000,
): Promise<GateResult> {
  const started = Date.now()
  const check = join(agentDir(root), "check.sh")
  if (!existsSync(check)) {
    return { ok: true, output: "", durationMs: 0, timedOut: false }
  }
  const result = await runScript(check, {
    cwd: root,
    timeoutMs,
    env: {
      MUAGBA_GATE_EVENT: event,
      MUAGBA_GATE_TIMEOUT: String(Math.floor(timeoutMs / 1000)),
    },
  })
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
  return {
    ok: result.code === 0 && !result.timedOut,
    output,
    durationMs: Date.now() - started,
    timedOut: result.timedOut,
  }
}

/** Best-effort: a final question is not a "done" claim. */
export function looksLikeQuestion(text: string): boolean {
  const tail = text.trim().slice(-600)
  if (!tail) return false
  if (/готово|готов|done|completed|finished/i.test(tail)) return false
  return /\?\s*$/.test(tail) || /(^|\n)\s*(вопрос|нужно ли|хочешь ли|подтверди)\b/i.test(tail)
}
