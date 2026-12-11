import { spawn } from "node:child_process"
import { existsSync } from "node:fs"

export type PolicyDecision = { decision: "allow" | "ask" | "deny"; reason: string }

const RANK: Record<string, number> = { allow: 0, ask: 1, deny: 2 }

// Запуск образца проекта. Свой минимальный spawn, а не adapter.runScript:
// модуль проверяется обычным node, который не разрешает импорт без
// расширения (OpenCode-загрузчик разрешает).
function runPolicy(script: string, input: string, cwd: string,
                   env?: Record<string, string | undefined>): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", [script], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
    child.stdout.on("data", (chunk) => (stdout += String(chunk)))
    child.on("error", () => {
      clearTimeout(timer)
      resolve({ code: 127, stdout })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout })
    })
    child.stdin.end(input)
  })
}

// Проектная политика веток — образец в `.opencode/hooks/branch_policy.py`.
// Файла нет — правила нет: схему веток проект выбирает сам. Из нескольких
// простых команд берётся самая строгая.
export async function evaluateBranchPolicy(
  policy: string,
  resources: string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
): Promise<PolicyDecision | null> {
  if (!existsSync(policy)) return null
  let best: PolicyDecision | null = null
  for (const resource of resources) {
    const result = await runPolicy(
      policy,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: resource },
        cwd: options.cwd,
      }),
      options.cwd,
      options.env,
    )
    if (result.code !== 0) continue
    try {
      const out = JSON.parse(result.stdout || "{}")
      const decision = String(out?.hookSpecificOutput?.permissionDecision ?? "")
      const reason = String(out?.hookSpecificOutput?.permissionDecisionReason ?? "")
      if (!Object.hasOwn(RANK, decision)) continue
      if (!best || RANK[decision] > RANK[best.decision]) {
        best = { decision: decision as PolicyDecision["decision"], reason }
      }
    } catch {
      // Битый вывод образца не должен ломать ход.
    }
  }
  return best
}
