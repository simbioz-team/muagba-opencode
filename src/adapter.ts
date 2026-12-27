import { spawn } from "node:child_process"
import { extname } from "node:path"

export interface RunResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface RunOptions {
  cwd: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  input?: string
  args?: string[]
}

/** Run a project script with a JSON payload on stdin. */
export function runScript(script: string, options: RunOptions): Promise<RunResult> {
  const ext = extname(script)
  const command = ext === ".py" ? "python3" : "bash"
  return new Promise((resolve) => {
    const child = spawn(command, [script, ...(options.args ?? [])], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let inputFailed = false
    child.stdin.on("error", () => { inputFailed = true })
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            child.kill("SIGKILL")
          }, options.timeoutMs)
        : undefined

    child.stdout.on("data", (chunk) => (stdout += String(chunk)))
    child.stderr.on("data", (chunk) => (stderr += String(chunk)))
    child.on("error", (error) => {
      if (timer) clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: stderr + String(error), timedOut })
    })
    child.on("close", (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: inputFailed ? 1 : code ?? 1, stdout, stderr, timedOut })
    })
    // Do not write an empty buffer to a short-lived check that already closed stdin.
    child.stdin.end(options.input)
  })
}

export function claudeToolInput(tool: string, input: any): any {
  if (tool === "shell") {
    return { tool_name: "Bash", tool_input: { command: String(input?.command ?? "") } }
  }
  if (tool === "write") {
    return { tool_name: "Write", tool_input: { file_path: String(input?.path ?? "") } }
  }
  if (tool === "patch") {
    const paths = String(input?.patchText ?? "")
      .split("\n")
      .map((line) => line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/)?.[1])
      .filter(Boolean)
    return {
      tool_name: "Write",
      tool_input: { file_path: paths[0] ?? "", patch_paths: paths },
    }
  }
  return { tool_name: "Edit", tool_input: { file_path: String(input?.path ?? input?.filePath ?? "") } }
}
