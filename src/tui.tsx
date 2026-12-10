import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { Show } from "solid-js"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"

type Counts = { spec: string; done: number; running: number; left: number; agents: string[] }

function journalPath(root: string): string {
  return join(root, ".opencode", "logs", "agents.jsonl")
}

function readCounts(root: string, sessionID: string): Counts {
  const specs = join(root, "specs")
  let spec = ""
  let done = 0
  let left = 0
  if (existsSync(specs)) {
    const dirs = readdirSync(specs)
      .filter((name) => /^\d{3}/.test(name))
      .sort()
      .reverse()
    for (const dir of dirs) {
      const file = join(specs, dir, "tasks.md")
      if (!existsSync(file)) continue
      const text = readFileSync(file, "utf8")
      spec = dir.slice(0, 3)
      done = (text.match(/^\s*-\s*\[[xX]\]/gm) ?? []).length
      left = (text.match(/^\s*-\s*\[ \]/gm) ?? []).length
      break
    }
  }

  const live = new Map<string, string>()
  const path = journalPath(root)
  if (existsSync(path)) {
    try {
      const size = statSync(path).size
      const fd = readFileSync(path)
      const text = fd.subarray(Math.max(0, size - 200_000)).toString("utf8")
      for (const line of text.split("\n")) {
        if (!line.trim()) continue
        try {
          const record = JSON.parse(line)
          const id = record.agent_id
          if (!id) continue
          if (record.session_id && record.session_id !== sessionID) continue
          if (record.event === "SubagentStart" && String(record.agent_type ?? "").includes("implementer")) {
            live.set(id, String(record.agent_type ?? ""))
          } else if (record.event === "SubagentStop") {
            live.delete(id)
          }
        } catch {
          // ignore a torn journal line
        }
      }
    } catch {
      // the panel must not crash the TUI
    }
  }
  return { spec, done, running: live.size, left, agents: [...live.values()] }
}

function ProgressPanel(props: { panel: any; compact: () => boolean }) {
  const context = usePlugin()
  const root = context.location?.directory ?? ""
  const counts = () => readCounts(root, props.panel.sessionID)
  const line = () => {
    const c = counts()
    if (!c.spec) return "MUAGBA · спеки нет"
    return `MUAGBA · ${c.spec} ✓${c.done} ⏵${c.running} ○${c.left}`
  }
  return (
    <box flexDirection="column" paddingLeft={1}>
      <text fg={context.theme.text.base}>{line()}</text>
      <Show when={!props.compact() && counts().agents.length > 0}>
        <text fg={context.theme.text.base}>{counts().agents.join(", ")}</text>
      </Show>
    </box>
  )
}

function StatusLine() {
  const context = usePlugin()
  const root = context.location?.directory ?? ""
  const counts = () => readCounts(root, "")
  return (
    <Show when={counts().spec}>
      <text fg={context.theme.text.base}>
        {`${counts().spec} ✓${counts().done} ⏵${counts().running} ○${counts().left}`}
      </text>
    </Show>
  )
}

export default Plugin.define({
  id: "muagba.base.tui",
  setup(context) {
    const [settings, update] = context.storage.store("progress", {
      initial: { compact: false },
    })
    const compact = () => settings().compact

    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === "muagba.progress"}>
          <ProgressPanel panel={panel} compact={compact} />
        </Show>
      ),
    })

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => <StatusLine />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "muagba.progress",
          title: "MUAGBA progress",
          group: "MUAGBA",
          slash: { name: "progress", arguments: true },
          run: async (input?: string) => {
            const value = String(input ?? "").trim()
            if (value === "compact" || value === "full") {
              await update((draft) => (draft.compact = value === "compact"))
              return
            }
            if (value === "off") {
              context.ui.panel.close()
              return
            }
            context.ui.panel.open("muagba.progress")
          },
        },
        {
          id: "muagba.progress.compact",
          title: "MUAGBA: свернуть панель",
          group: "MUAGBA",
          run: async () => {
            await update((draft) => (draft.compact = !draft.compact))
          },
        },
      ],
    }))
  },
})
