import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { agentDir } from "./config.ts"
import { checkReportDirectory } from "./shared/runtime-paths.ts"
import { prepareWorktreeEnv } from "./shared/worktree-env.ts"
import { runScript } from "./adapter.ts"
import { requiresWriterIsolation } from "./permissions.ts"

export function shouldGateSession(meta: {parentID?: string; agent?: string}) {
  return !meta.parentID || requiresWriterIsolation(meta.agent ?? "")
}

export interface GateResult {
  checks?: GateCheck[]
  ok: boolean
  skipped?: boolean
  output: string
  durationMs: number
  timedOut: boolean
  code: number
}

export type GateCheck = { check: string; outcome: string; duration_ms: number; reused?: boolean }

// Supplementary display data must never determine the gate verdict.
export function displayedChecks(stdout: string): GateCheck[] | undefined {
  const line = stdout.trimEnd().split("\n").at(-1)
  if (!line?.startsWith("MUAGBA_CHECKS ") || line.length > 131072) return
  try {
    const records = JSON.parse(line.slice("MUAGBA_CHECKS ".length))
    if (!Array.isArray(records) || !records.every(r =>
      typeof r?.check === "string" && Number.isSafeInteger(r.duration_ms) && r.duration_ms >= 0 &&
      ["passed", "failed", "unavailable", "invalidated"].includes(r.outcome))) return
    return records.map(({ check, outcome, duration_ms, reused }) =>
      ({ check, outcome, duration_ms, reused: reused === true }))
  } catch { return }
}

export interface GateFailure {
  code: number
  outputTail: string
  logPath?: string
}

export interface TreeState {
  head: string
  dirty: boolean
}

function git(root: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return ""
  }
}

export function treeState(root: string): TreeState {
  const head = git(root, "rev-parse", "HEAD").trim()
  try {
    const status = execFileSync("git", ["-C", root, "status", "--porcelain=v1", "-z",
      "--untracked-files=normal", "--ignore-submodules=none"], {stdio:["ignore","pipe","ignore"]})
    return {head, dirty: !head || status.length > 0}
  } catch {
    return {head, dirty: true}
  }
}

/** Run the project's single check command, as the Claude Stop hook did. */
export async function runGate(
  root: string,
  event: "Stop" | "SubagentStop" | "Ready",
  timeoutMs = 1_500_000,
  run = runScript,
): Promise<GateResult> {
  const started = Date.now()
  const check = join(agentDir(root), "check.sh")
  if (!existsSync(check)) {
    return { ok: false, skipped: true, output: "Нет скрипта проверки", durationMs: 0, timedOut: false, code: 0 }
  }
  await prepareWorktreeEnv(root)
  const result = await run(check, {
    cwd: root,
    timeoutMs,
    args: event === "Ready" ? ["--ready"] : [],
    env: {
      MUAGBA_GATE_EVENT: event === "Ready" ? "" : event,
      MUAGBA_GATE_TIMEOUT: String(Math.floor(timeoutMs / 1000)),
      MUAGBA_GATE_BASE: "",
      MUAGBA_GATE_CHANGED: "",
      MUAGBA_CHECK_RESUME: "",
      ...(event === "Ready" ? { MUAGBA_MONITOR_CHECKS: "1" } : {}),
    },
  })
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
  const skipped = result.code === 0 && !result.timedOut &&
    /^(?:Нет (?:настроенных|применимых) проверок\.|check\.sh: проверка кода ещё не настроена .*гейта нет\.|==> .* \(пропущено: зелёное в прошлом прогоне\))\s*$/m.test(output)
  return {
    ok: result.code === 0 && !result.timedOut && !skipped,
    skipped,
    output,
    durationMs: Date.now() - started,
    timedOut: result.timedOut,
    code: result.code,
    ...(event === "Ready" ? { checks: displayedChecks(result.stdout) } : {}),
  }
}

/** Keep the excerpt in shared state, and the full report in the checked worktree. */
export function recordGateFailure(root: string, result: GateResult, revision = ""): GateFailure {
  const failure: GateFailure = { code: result.code, outputTail: result.output.slice(-6_000) }
  if (!result.output) return failure
  try {
    const directory = checkReportDirectory(root, revision)
    const path = join(directory, `${randomUUID()}.log`)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(path, result.output + "\n", { flag: "wx", mode: 0o600 })
    failure.logPath = path
  } catch {
    // Keep the diagnostic excerpt if no log file can be written.
  }
  return failure
}

/** Best-effort: a final question is not a "done" claim. */
export function looksLikeQuestion(text: string): boolean {
  const tail = text.trim().slice(-600)
  if (!tail) return false
  if (/готово|готов|done|completed|finished/i.test(tail)) return false
  return /\?\s*$/.test(tail) || /(^|\n)\s*(вопрос|нужно ли|хочешь ли|подтверди)\b/i.test(tail)
}
