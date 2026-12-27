import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { agentDir } from "./config.ts"
import { checkReportDirectory } from "./shared/runtime-paths.ts"
import { runScript } from "./adapter.ts"
import { requiresWriterIsolation } from "./permissions.ts"
import { isDeliveryTask } from "./branches.ts"

export function shouldGateSession(meta: {parentID?: string; agent?: string}) {
  return !meta.parentID || requiresWriterIsolation(meta.agent ?? "")
}

export interface GateResult {
  ok: boolean
  skipped?: boolean
  output: string
  durationMs: number
  timedOut: boolean
  code: number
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
  event: "Stop" | "SubagentStop",
  timeoutMs = 1_500_000,
  run = runScript,
): Promise<GateResult> {
  const started = Date.now()
  const check = join(agentDir(root), "check.sh")
  if (!existsSync(check)) {
    return { ok: false, skipped: true, output: "Нет скрипта проверки", durationMs: 0, timedOut: false, code: 0 }
  }
  const before = event === "SubagentStop" && existsSync(join(agentDir(root), "branch-rules.json")) &&
    isDeliveryTask(root, git(root, "branch", "--show-current").trim()) ? treeState(root) : undefined
  const result = await run(check, {
    cwd: root,
    timeoutMs,
    env: {
      MUAGBA_GATE_EVENT: event,
      MUAGBA_GATE_TIMEOUT: String(Math.floor(timeoutMs / 1000)),
    },
  })
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
  const skipped = result.code === 0 && !result.timedOut &&
    /^check\.sh: проверка кода ещё не настроена .*гейта нет\.\s*$/m.test(output)
  if (before?.head && !before.dirty) {
    const after = treeState(root)
    const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()
    if (common) {
      const dir = join(common, "muagba-delivery", "quick")
      const path = join(dir, before.head)
      if (!after.dirty && after.head === before.head && result.code === 0 && !result.timedOut && !skipped) {
        mkdirSync(dir, {recursive: true})
        writeFileSync(path, "SubagentStop\n")
      } else {
        rmSync(path, {force:true})
      }
    }
  }
  return {
    ok: result.code === 0 && !result.timedOut && !skipped,
    skipped,
    output,
    durationMs: Date.now() - started,
    timedOut: result.timedOut,
    code: result.code,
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
