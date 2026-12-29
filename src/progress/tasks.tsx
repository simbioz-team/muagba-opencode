import { usePlugin } from "@opencode/plugin/tui"
import { For, Show } from "solid-js"
import type { Assignment, Card } from "./narta.ts"

const labels = {
  new: "новая", triage: "разбор", in_progress: "в работе", review: "приёмка",
  cancelled: "отменена", done: "готово", pending: "ожидает", in_review: "ревью",
}

function summary(card: Card) {
  const active = card.steps.filter(s => s.state === "in_progress" || s.state === "in_review")
  const status = labels[card.status] ?? card.status
  if (!active.length) return `${status} · шаги ${card.done}/${card.total}`
  if (active.length > 3) return `${status} · активны ${active.length} · готово ${card.done}/${card.total}`
  const numbers = active.map(s => s.position).join(",")
  const positions = active.some(s => s.position > card.total) ? `№${numbers}` : `${numbers}/${card.total}`
  return `${status} · ${active.length === 1 ? "шаг" : "шаги"} ${positions}`
}

export function NartaTasks(props: {
  items: Assignment[]
  sidebar?: boolean
  focused?: boolean
  error?: boolean
  selected?: string
  expanded?: boolean
  select?: (id: string, expanded: boolean) => void
}) {
  const ctx = usePlugin()
  const current = () => props.items.find(x => x.id === props.selected) ??
    props.items.find(x => x.card?.status === "in_progress") ?? props.items[0]
  const toggle = (id: string) => props.select?.(id, id !== current()?.id || !props.expanded)
  const move = (offset: number) => {
    const index = props.items.indexOf(current()) + offset
    if (props.items[index]) props.select?.(props.items[index].id, false)
  }
  if (!props.sidebar) ctx.keymap.layer(() => ({
    mode: "global", enabled: () => !!props.focused && !!current(),
    commands: [
      { id: "muagba.tasks.next", title: "Следующая задача", bind: "down", run: () => move(1) },
      { id: "muagba.tasks.previous", title: "Предыдущая задача", bind: "up", run: () => move(-1) },
      { id: "muagba.tasks.toggle", title: "Шаги задачи", bind: "enter", run: () => toggle(current().id) },
    ],
  }))
  const complete = () => props.items.every(x => x.card)
    ? props.items.filter(x => x.card.status === "done").length : "—"
  const rows = () => props.sidebar ? [current()] : props.items
  return <box flexDirection="column">
    <text>{`Narta · задачи ${complete()}/${props.items.length}${props.error || props.items.some(x => x.stale) ? " · ⚠" : ""}`}</text>
    <For each={rows()}>{item => {
      const selected = () => current()?.id === item.id
      const open = () => !props.sidebar && selected() && props.expanded
      const card = item.card
      return <box flexDirection="column">
        <box onMouseDown={() => toggle(item.id)}>
          <text fg={selected() ? ctx.theme.text.base : undefined} wrapMode="word">
            {`${selected() ? "›" : " "} ${open() ? "▾" : "▸"} ${card?.key ?? item.key ?? item.id} ${card?.title ?? ""}`}
          </text>
        </box>
        <Show when={card} fallback={<text>  Narta · нет снимка · нужен get_task</text>}>
          <text>{`  ${summary(card)}`}</text>
          <Show when={item.stale || props.error}>
            <text>{`  Устарело · ${new Date(card?.at).toLocaleString("ru-RU")}`}</text>
          </Show>
          <Show when={open()}>
            <Show when={card?.total > 0}><text>{`  Готово ${card?.done}/${card?.total}`}</text></Show>
            <For each={card?.steps}>{step =>
              <text wrapMode="word">{`  ${step.state === "done" ? "✓" : step.state === "pending" ? "○" : "●"} ${step.position} ${step.title} · ${labels[step.state]}`}</text>
            }</For>
          </Show>
        </Show>
        <Show when={open() && item.local}>
          <text>{`  MUAGBA · попыток ${item.local?.attempts} · ${item.local?.tokens ?? "—"} ток.`}</text>
        </Show>
      </box>
    }}</For>
    <text>{props.sidebar ? "/progress · все задачи" : "↑↓ Задача · Enter Шаги"}</text>
  </box>
}
