import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { createResource, For, Show } from "solid-js"
import { Progress } from "./progress-rpc"
import { watchSavedPermissions } from "./permissions/saved.ts"
import { watchUpdateForms } from "./permissions/update-forms.tsx"
import type { TaskProgress } from "./task-progress"

const icons = { done: "✓", running: "↻", checking: "●", blocked: "!", accepted: "◇", pending: "○" }
const labels = { done: "", running: "", checking: "на проверке", blocked: "заблокировано", accepted: "шаги приняты", pending: "" }
const sidebarOrder = ["running", "checking", "blocked", "accepted", "done", "pending"]

type ProgressSnapshot = {
  sessionID: string
  progress: TaskProgress | null
  error: boolean
  directory?: string
}

function isCompact(settings: { compact: boolean } | (() => { compact: boolean })) {
  return (typeof settings === "function" ? settings() : settings).compact
}

function doneCount(progress: TaskProgress) {
  return progress.tasks.filter(task => task.status === "done").length
}

function TaskList(props: { progress: TaskProgress; compact: boolean; sidebar?: boolean }) {
  const context = usePlugin()
  const done = () => doneCount(props.progress)
  const percent = () => Math.floor(100 * done() / props.progress.tasks.length)
  const bar = () => {
    const filled = Math.floor(percent() / 10)
    return "━".repeat(filled) + "░".repeat(10 - filled)
  }
  const rows = () => props.sidebar
    ? [...props.progress.tasks].sort((a, b) => sidebarOrder.indexOf(a.status) - sidebarOrder.indexOf(b.status)).slice(0, 10)
    : props.progress.tasks
  const remaining = () => props.progress.tasks.length - rows().length

  return (
    <box flexDirection="column">
      <text fg={context.theme.text.base}>{`Задачи ${props.progress.feature}  ${done()}/${props.progress.tasks.length}`}</text>
      <text fg={context.theme.text.base}>{`${bar()}  ${percent()}%`}</text>
      <For each={rows()}>
        {(task) => {
          const details = () => [
            labels[task.status],
            task.roles.join(", "),
            task.tokens == null ? "" : `${task.tokens.toLocaleString("ru-RU")} ток.`,
          ].filter(Boolean).join(" · ")
          return (
            <box flexDirection="column">
              <text fg={context.theme.text.base} wrapMode={props.sidebar ? "none" : "word"}>
                {`${icons[task.status]} ${task.id}  ${task.title}`}
              </text>
              <Show when={!props.compact && details()}>
                <text fg={context.theme.text.base} wrapMode={props.sidebar ? "none" : "word"}>{`  ${details()}`}</text>
              </Show>
            </box>
          )
        }}
      </For>
      <Show when={remaining() > 0}>
        <text fg={context.theme.text.base}>{`Ещё ${remaining()} · /progress`}</text>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "muagba.base.tui",
  setup(context) {
    const stopPermissions = watchSavedPermissions(context)
    const stopForms = watchUpdateForms(context)
    const [settings, update] = context.storage.store("progress", { initial: { compact: false } })
    const compact = () => isCompact(settings)
    const activeSession = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const selected = new Map<string, string>()
    const [snapshot, { refetch }] = createResource<ProgressSnapshot, string>(activeSession, async (sessionID, previous) => {
      const owner = context.data.session.root(sessionID)
      const location = (owner && context.data.session.get(owner)?.location) ||
        context.data.session.get(sessionID)?.location || context.location
      try {
        const result = await context.client.rpc(Progress).snapshot(
          { sessionID, feature: selected.get(sessionID) }, { location, signal: AbortSignal.timeout(8_000) },
        ) as { progress: TaskProgress | null }
        return { sessionID, progress: result.progress, error: false, directory: location?.directory }
      } catch {
        const last = previous.value
        return { sessionID, progress: last?.sessionID === sessionID ? last.progress : null,
          error: true, directory: location?.directory }
      }
    })
    const progress = (sessionID = activeSession()) => {
      const data = snapshot.latest
      return data?.sessionID === sessionID ? data?.progress : undefined
    }
    const refresh = setInterval(() => {
      if (activeSession() && !snapshot.loading) void refetch()
    }, 3_000)

    context.ui.slot({
      prepend: "sidebar.content",
      render: (sidebar) => (
        <Show when={progress(sidebar.sessionID)}>
          {(data) => <TaskList progress={data()} compact={compact()} sidebar />}
        </Show>
      ),
    })

    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === "muagba.progress"}>
          <scrollbox flexGrow={1} paddingLeft={1}>
            <Show when={snapshot.latest?.error}>
              <text wrapMode="word">Не удалось обновить задачи Muagba. Повторяю запрос…</text>
            </Show>
            <Show when={progress(panel.sessionID)} fallback={
              <text wrapMode="word">{snapshot.latest?.sessionID !== panel.sessionID ? "Загрузка задач…" :
                `Каталог: ${snapshot.latest?.directory ?? "не определён"}\n` +
                (snapshot.latest?.error ? "Проверь подключение плагина в этой сессии." :
                  "Список задач не выбран. Укажи номер из specs/<NNN>-<ключ>/tasks.md, например /progress 001.")}</text>
            }>
              {(data) => <TaskList progress={data()} compact={compact()} />}
            </Show>
          </scrollbox>
        </Show>
      ),
    })

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => (
        <Show when={progress()}>
          {(data) => (
            <text fg={context.theme.text.base}>
              {`${data().feature} ✓${doneCount(data())} ⏵${data().tasks.filter(task => task.status === "running").length} ○${data().tasks.length - doneCount(data())}`}
            </text>
          )}
        </Show>
      ),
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
              await update((draft) => { draft.compact = value === "compact" })
              return
            }
            if (value === "off") {
              context.ui.panel.close()
              return
            }
            const sessionID = activeSession()
            if (!sessionID) {
              context.ui.toast.show({message: "Открой сессию проекта и вызови /progress", variant: "info"})
              return
            }
            if (/^\d{3}$/.test(value)) selected.set(sessionID, value)
            if (value === "auto") selected.delete(sessionID)
            void refetch()
            context.ui.panel.open("muagba.progress")
          },
        },
        {
          id: "muagba.progress.compact",
          title: "MUAGBA: свернуть панель",
          group: "MUAGBA",
          run: async () => {
            await update((draft) => { draft.compact = !draft.compact })
          },
        },
      ],
    }))
    return () => { stopForms(); stopPermissions(); clearInterval(refresh) }
  },
})
