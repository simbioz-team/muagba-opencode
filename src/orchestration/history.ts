import {execFile} from "node:child_process"
import {createHash} from "node:crypto"
import {promisify} from "node:util"
import {relative, resolve, isAbsolute, basename} from "node:path"
import type {Dispatch} from "../orchestration.ts"
import {isJournalNotice} from "./journal.ts"

// A terminal tool error is an observation available to the worker. Only the
// final response and matching idle outcome can establish successful delivery.
function finishedTool({state}: any) {
  if (state?.status === "completed") return true
  return state?.status === "error" && state.input && typeof state.input === "object" &&
    !Array.isArray(state.input) && typeof state.error?.type === "string" && state.error.type.trim() &&
    typeof state.error.message === "string" && state.error.message.trim()
}

// OpenCode 2.6.7 reports shell calls cancelled before launch as tool.execution.
function interruptedBeforeStart(part: any) {
  return part?.type === "tool" && part.name === "shell" && finishedTool(part) &&
    part.state.status === "error" && part.state.error.type === "tool.execution" &&
    part.state.error.message === "Command interrupted by the user before it started."
}

// The plugin SessionDomain does not expose message.list. Read only the
// bound child's transcript, never include its contents in diagnostics.
export async function transcript(sessionID: string) {
  const rows: unknown[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const query = new URLSearchParams({limit:"100", ...(cursor ? {cursor} : {order:"asc"})})
    const path = `/api/session/${encodeURIComponent(sessionID)}/message?${query}`
    try {
      const {stdout} = await promisify(execFile)("opencode", ["api","get",path],
        {encoding:"utf8", timeout:20000, maxBuffer:8 * 1024 * 1024})
      const page = JSON.parse(stdout)
      if (!Array.isArray(page.data)) throw new Error()
      rows.push(...page.data)
      cursor = page.cursor?.next
      if (cursor) {
        if (typeof cursor !== "string" || seen.has(cursor) || seen.size >= 99) throw new Error()
        seen.add(cursor)
      }
    } catch {
      throw new Error("Cannot verify worker message history; reconcile the dispatch")
    }
  } while (cursor)
  return rows
}

function isCatalogUpdate(row: Record<string,any>) {
  const source = "core/codemode"
  const {notice, instructionSources: sources, instructionDelta: delta} = row.metadata ?? {}
  return row.type === "system" && notice === "instructions" &&
    Array.isArray(sources) && sources.length === 1 && sources[0] === source &&
    delta && Object.keys(delta).length === 1 && typeof delta[source] === "string" &&
    /^[a-f0-9]{64}$/.test(delta[source]) && row.description === `Instructions updated: ${source}` &&
    typeof row.text === "string" && row.text.startsWith(
      "Code Mode catalog updated.\n\nAdded or updated tools (replaces any earlier signature):\n- tools.")
}

// Only stopped runs may use this evidence to release a worker. Never use
// it to validate a review, trigger a gate or credit an acceptance result.
export async function stoppedHistory(rows: unknown[], deliveries: Dispatch[], directory: string, base: string) {
  if (!isAbsolute(directory) || !/^[a-f0-9]{40}$/.test(base)) return
  const notices = new Set<unknown>()
  const shells = new Map<string,string>()
  for (const value of rows) {
    const row = value as Record<string,any>
    if (shells.size && (row?.type === "user" || row?.type === "idle")) return
    if (row?.type === "assistant" && Array.isArray(row.content)) {
      for (const part of row.content) {
        const state = part?.state
        if (part?.type !== "tool" || part.name !== "shell" || state?.metadata?.status !== "running") continue
        if (state.status !== "completed") return
        const id = state.metadata.shellID
        if (typeof id !== "string" || !/^sh_[a-zA-Z0-9]+$/.test(id) || shells.has(id) ||
            typeof state.input?.command !== "string" || !state.input.command) return
        shells.set(id,state.input.command)
      }
    }
    if (row?.type !== "synthetic") continue
    if (row.metadata?.source === "shell") {
      const {shellID,jobID,state,exit,truncated,outputLength} = row.metadata
      const command = shells.get(shellID)
      const prefix = `<background-result kind="shell" id="${shellID}" state="completed" command="${command}">\n`
      const suffix = "\n</background-result>"
      if (!command || jobID !== shellID || state !== "completed" || truncated !== false ||
          !Number.isInteger(exit) || Object.keys(row.metadata).length !== 7 ||
          row.description !== command || typeof row.text !== "string" ||
          !row.text.startsWith(prefix) || !row.text.endsWith(suffix) ||
          row.text.length - prefix.length - suffix.length !== outputLength) return
      shells.delete(shellID)
      notices.add(value)
      continue
    }
    const paths = row.metadata?.instruction?.paths
    if (!Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== "string" ||
        Object.keys(row.metadata).length !== 1 || Object.keys(row.metadata.instruction).length !== 1) return
    const path = paths[0]
    const file = relative(directory,path)
    if (resolve(directory,file) !== path || file.startsWith("../") || isAbsolute(file) ||
        basename(file) !== "AGENTS.md" || row.description !== `Loaded ${file}`) return
    try {
      const {stdout} = await promisify(execFile)("git",["cat-file","blob",`${base}:${file}`],
        {cwd:directory,encoding:"utf8",timeout:5000,maxBuffer:1024*1024})
      if (row.text !== `Instructions from: ${path}\n${stdout}`) return
    } catch { return }
    notices.add(value)
  }
  if (!shells.size) return matchHistory(rows,deliveries,notices)
}

export function correlate(rows: unknown[], deliveries: Dispatch[]) {
  return matchHistory(rows,deliveries)
}

function matchHistory(rows: unknown[], deliveries: Dispatch[], stopped?: Set<unknown>) {
  const ids = new Set<string>()
  let index = 0
  let pending = false
  let answer: string | undefined
  let outcome: string | undefined
  for (const value of rows) {
    const row = value as Record<string,any>
    if (!row || typeof row.id !== "string" || !row.id || ids.has(row.id)) return
    ids.add(row.id)
    const d = deliveries[index]
    if (!index && !pending && ["location-switched","agent-switched","model-switched"].includes(row.type)) continue
    if (row.type === "compaction" && !pending && !answer && index < deliveries.length) continue
    if (pending && !answer && (isJournalNotice(row) || isCatalogUpdate(row) || stopped?.has(row))) continue
    if (row.type === "user") {
      if (pending || !d || row.id !== d.id || row.metadata?.dispatch !== d.id ||
          typeof row.text !== "string" || createHash("sha256").update(row.text).digest("hex") !== d.digest) return
      pending = true
      outcome = undefined
    } else if (row.type === "assistant" && pending && !answer && Array.isArray(row.content)) {
      const tools = row.content.filter((p:any) => p?.type === "tool")
      // The ordinary path cannot authenticate a background completion.
      if (!stopped && tools.some((p:any)=>p.name === "shell" && p.state?.metadata?.status === "running")) return
      const end = rows.at(-1) as Record<string,unknown>
      if (stopped && index === deliveries.length - 1 && row === rows.at(-2) &&
          end?.type === "idle" && end.outcome === "interrupted" &&
          row.finish === "error" && row.error?.type === "aborted" &&
          tools.length && row.content.every(interruptedBeforeStart)) continue
      if (stopped && row.finish === "error" && row.error?.type === "aborted" &&
          tools.some((p:any)=>p.state?.status === "error" && p.state.error?.type === "aborted") &&
          tools.every(finishedTool)) continue
      if (row.finish === "tool-calls" && tools.length && tools.every(finishedTool)) continue
      if (row.finish !== "stop" || tools.length ||
          !row.content.some((p:any) => p?.type === "text" && typeof p.text === "string" && p.text.trim())) return
      answer = row.id
    } else if (row.type === "idle") {
      if (!pending) {
        if (index >= deliveries.length || row.outcome !== "succeeded") return
        continue
      }
      if (!d || d.answerID && d.answerID !== answer) return
      outcome = row.outcome
      if (outcome === "succeeded" ? !answer : !["failed","interrupted"].includes(row.outcome)) return
      index++
      pending = false
      if (index < deliveries.length) {
        if (outcome !== "succeeded" || !d.answerID) return
        answer = undefined
      }
    } else return
  }
  if (!pending && outcome && index === deliveries.length) return {outcome, answer}
}
