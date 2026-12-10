import { Plugin } from "@opencode/plugin"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const BUS_TYPES = [
  "session.created",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.ended",
  "permission.asked",
  "permission.replied",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
]

export default Plugin.define({
  id: "muagba.spike",
  async setup(ctx) {
    const root = ctx.location.directory
    const logDir = join(root, ".opencode/logs")
    mkdirSync(logDir, { recursive: true })
    const logFile = join(logDir, "spike.log")
    const log = (rec: Record<string, unknown>) => {
      appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n")
    }
    log({ event: "setup", root, version: ctx.app.version })

    await ctx.tool.hook("execute.before", (event: any) => {
      const input = event.input ?? {}
      const path = String(input.path ?? input.filePath ?? "")
      log({ event: "before", tool: event.tool, input })
      if (event.tool === "write" && path.endsWith("protected.txt")) {
        throw new Error("SPIKE: write to protected.txt is blocked")
      }
      if (event.tool === "edit" && path.includes("protected.txt")) {
        throw new Error("SPIKE: edit protected.txt is blocked")
      }
      if (event.tool === "patch" && JSON.stringify(input).includes("protected.txt")) {
        throw new Error("SPIKE: patch touching protected.txt is blocked")
      }
      if (event.tool === "shell" && String(input.command ?? "").includes("SPIKE_DENY")) {
        throw new Error("SPIKE: shell command blocked")
      }
    })

    await ctx.tool.hook("execute.after", (event: any) => {
      log({
        event: "after",
        status: event.status,
        tool: event.tool,
        keys: Object.keys(event),
        input: event.input,
        error: event.error?.message,
        resultType: typeof event.result,
      })
    })

    await ctx.permission.hook("evaluate", (event: any) => {
      log({
        event: "permission",
        action: event.action,
        resources: event.resources,
        effect: event.effect,
      })
      if ((event.resources ?? []).some((r: string) => String(r).includes("SPIKE_PERM"))) {
        event.effect = "deny"
        event.message = "SPIKE: permission denied"
      }
    })

    await ctx.agent.transform((editor: any) => {
      editor.update("spike-child", (agent: any) => {
        agent.description = "Spike child agent: reply with CHILD_OK"
        agent.mode = "subagent"
        agent.system = "You are the spike child. Reply exactly with CHILD_OK and do nothing else."
      })
      editor.update("spike-worker", (agent: any) => {
        agent.description = "Spike worktree worker: report pwd"
        agent.mode = "subagent"
        agent.system =
          "Run the shell command `pwd`, then reply with WORKTREE_OK and the exact output. Do nothing else."
      })
      editor.update("spike-lead", (agent: any) => {
        agent.description = "Spike lead: launch spike-child and report"
        agent.mode = "subagent"
        agent.system =
          "Use the subagent tool with agent spike-child and prompt 'say hi'. Wait for its report, then reply with LEAD_OK and the child's reply."
      })
    })

    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "spike_dispatch",
        description: "Create a child session in a new git worktree and prompt it",
        input: {
          type: "object",
          properties: { prompt: { type: "string" } },
          required: ["prompt"],
          additionalProperties: false,
        },
        execute: async (input: any, context: any) => {
          const projectID = (ctx.location as any).project?.id
          log({ event: "dispatch_start", projectID, parent: context.sessionID })
          const wt = await ctx.worktree.create({ projectID, name: `spike-${Date.now()}` })
          log({ event: "dispatch_worktree", directory: wt.directory })
          const child = await ctx.session.create({
            parentID: context.sessionID,
            agent: "spike-worker",
            title: "Spike worktree child",
          })
          await ctx.session.move({ sessionID: child.id, directory: wt.directory })
          log({ event: "dispatch_moved", sessionID: child.id, directory: wt.directory })
          await ctx.session.prompt({ sessionID: child.id, text: input.prompt })
          return { content: `spike_dispatch worktree=${wt.directory} session=${child.id}` }
        },
      })
    })

    await ctx.skill.transform((editor: any) => {
      editor.add({
        id: "spike-skill",
        name: "Spike Skill",
        description: "Spike test skill",
        path: join(root, ".opencode/skills/spike-skill/SKILL.md"),
        content: "When loaded, reply exactly with: SPIKE_SKILL_LOADED",
      })
    })

    await ctx.command.transform((editor: any) => {
      editor.add({
        name: "spike-command",
        description: "Spike test command",
        execute: async ({ sessionID, delivery }: any) => {
          log({ event: "command", name: "spike-command", sessionID })
          await ctx.session.prompt({
            sessionID,
            text: "SPIKE_COMMAND_RAN: reply with exactly SPIKE_COMMAND_RAN",
            delivery,
          })
        },
      })
    })

    const firedGate = new Set<string>()
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const e of ctx.event.subscribe({ signal: controller.signal })) {
          if (!BUS_TYPES.includes(e.type)) continue
          const data: any = (e as any).data ?? {}
          log({ event: "bus", type: e.type, data })
          if (e.type === "session.execution.succeeded") {
            const sid = data.sessionID as string
            let info: any = null
            try {
              info = await ctx.session.get({ sessionID: sid })
            } catch (err) {
              log({ event: "session_get_error", sessionID: sid, error: String(err) })
            }
            log({
              event: "execution_done",
              sessionID: sid,
              infoKeys: info ? Object.keys(info) : null,
              info,
              parentID: info?.parentID,
              agent: info?.agent,
              location: info?.location?.directory,
            })
            if (
              existsSync(join(root, ".opencode/spike-gate")) &&
              !firedGate.has(sid) &&
              !info?.parentID
            ) {
              firedGate.add(sid)
              const countFile = join(root, ".opencode/spike-gate-count")
              const count = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0
              writeFileSync(countFile, String(count + 1))
              log({ event: "gate_fire", sessionID: sid, count: count + 1 })
              await ctx.session.prompt({
                sessionID: sid,
                text: "SPIKE_GATE: the turn was reopened by the plugin. Reply with exactly SPIKE_GATE_SEEN.",
                delivery: "queue",
              })
            }
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) log({ event: "bus_error", error: String(err) })
      }
    })()

    return () => controller.abort()
  },
})
