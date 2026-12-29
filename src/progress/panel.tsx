import { usePlugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import type { Row, Section } from "./monitor"
import { navigate, sections, tree, type View } from "./navigation"

export function Monitor(props: {
  rows: Row[]; width: number; focused: boolean; focus: () => void
  view: View; update: (view: View) => void; error: boolean
}) {
  const ctx = usePlugin()
  const model = createMemo(() => tree(props.rows, props.view))
  const boxes = new Map<Section, ScrollBoxRenderable>()
  const [ranges, setRanges] = createSignal(new Map<Section, string>())
  const scroll = props.view.scroll
  function remember() {
    const next = new Map<Section, string>()
    for (const [section, box] of boxes) {
      if (box.isDestroyed || !box.height) continue
      scroll?.set(section, box.scrollTop)
      if (box.scrollHeight > box.height)
        next.set(section, ` ${box.scrollTop + 1}–${box.scrollTop + box.height}/${box.scrollHeight}`)
    }
    if (sections.some(s => next.get(s) !== ranges().get(s))) setRanges(next)
  }
  const timer = setInterval(remember, 250)
  onCleanup(() => clearInterval(timer))
  function attach(section: Section, box: ScrollBoxRenderable) {
    boxes.set(section, box)
    const top = scroll?.get(section)
    if (top) setTimeout(() => { if (!box.isDestroyed) box.scrollTop = top }, 0)
  }
  function act(key: string, id?: string) {
    if (id) props.focus()
    const next = navigate(props.rows, props.view, key, id)
    if (key === "enter" && next.cursor?.startsWith("agent:") && next.cursor.endsWith(":id")) {
      ctx.ui.router.navigate({ type: "session", sessionID: next.cursor.slice(6, -3) })
      return
    }
    props.update(next)
    const row = model().visible.get(next.cursor)
    if (row && row.parent) setTimeout(() => {
      const box = boxes.get(row.section)
      if (box && !box.isDestroyed && model().cursor === row.id) box.scrollChildIntoView(row.id)
    }, 0)
  }
  ctx.keymap.layer(() => ({
    mode: "global", enabled: () => props.focused,
    commands: ["up", "down", "left", "right", "enter"].map(key => ({
      id: `muagba.monitor.${key}`, title: `MUAGBA · ${key}`, bind: key, run: () => act(key),
    })),
  }))
  const line = (id: string) => {
    const row = () => model().visible.get(id)
    const selected = () => model().cursor === id
    const prefix = () => model().children.has(id) ? model().open.has(id) ? "▾ " : "▸ " : "  "
    const label = () => props.width >= 50 && row()?.wide ? row().wide : row()?.text
    const range = () => row()?.parent || !model().open.has(id) ? "" : ranges().get(row()?.section) ?? ""
    const color = () => {
      const text = ctx.theme.text
      if (selected()) return text.selection
      if (row()?.section === "attention") return text.feedback.warning.base
      if (!row()?.parent) return text.feedback.info.base
      if (row()?.text.startsWith("×")) return text.feedback.error.base
      if (row()?.text.startsWith("✓") || row()?.text.startsWith("●")) return text.feedback.success.base
      return row()?.tone === "muted" ? text.muted : text.base
    }
    return <box id={id} flexShrink={0} flexDirection="column" onMouseDown={() => act("enter", id)}>
      <text fg={color()} bg={selected() ? ctx.theme.background.selection : undefined} wrapMode="word">
        {`${selected() ? "›" : " "}${prefix()}${label() ?? ""}${range()}`}
      </text>
      <Show when={row()?.note}><text fg={ctx.theme.text.muted} wrapMode="word">{`   ${row()?.note}`}</text></Show>
    </box>
  }
  return <box flexGrow={1} flexDirection="column" minHeight={0}>
    <Show when={props.error}><text>! Данные устарели · повторяю</text></Show>
    <For each={sections}>{section => {
      const items = createMemo(() => model().keys.filter(id => id !== section && model().visible.get(id)?.section === section))
      return <Show when={model().visible.has(section)}>
        {line(section)}
        <Show when={items().length}>
          <scrollbox ref={el => attach(section, el)} minHeight={1}
            flexGrow={section === "tasks" ? 1 : 0} flexShrink={section === "tasks" ? 1 : 0}
            flexBasis={section === "tasks" ? 0 : "auto"}
            maxHeight={section === "attention" ? "12%" : section === "agents" ? "48%" : section === "session" ? "20%" : "100%"}>
            <For each={items()}>{line}</For>
          </scrollbox>
        </Show>
      </Show>
    }}</For>
    <Show when={!model().open.has("tasks")}><box flexGrow={1} /></Show>
    <text wrapMode="none"> ↑↓ Выбор · Enter Детали · ← Назад</text>
  </box>
}
