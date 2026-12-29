import type { Row, Section } from "./monitor.ts"

export const sections: Section[] = ["attention", "agents", "tasks", "session"]
export type View = { cursor?: string; expanded: Map<string, boolean>; scroll?: Map<Section, number> }
export function tree(rows: Row[], view: View) {
  const children = new Set(rows.map(r => r.parent))
  const open = new Set<string>()
  const visible = new Map<string, Row>()
  for (const section of sections) {
    for (const row of rows) {
      if (row.section !== section || (row.parent && !open.has(row.parent))) continue
      visible.set(row.id, row)
      if (view.expanded.get(row.id) ?? row.open) open.add(row.id)
    }
  }
  const keys = [...visible.keys()]
  const cursor = visible.has(view.cursor) ? view.cursor : keys.find(k => k.startsWith("task:") || k.startsWith("local:")) ?? keys[0]
  return { visible, children, open, keys, cursor }
}

export function navigate(rows: Row[], view: View, action: string, clicked?: string): View {
  const { visible, children, open, keys, cursor } = tree(rows, view)
  const id = clicked ?? cursor
  const row = visible.get(id)
  if (!row) return view
  if (action === "up" || action === "down")
    return { ...view, cursor: keys[keys.indexOf(id) + (action === "up" ? -1 : 1)] ?? id }
  if (action === "left" && !open.has(id)) return { ...view, cursor: row.parent ?? id }
  if (!children.has(id)) return { ...view, cursor: id }
  const expanded = new Map(view.expanded)
  expanded.set(id, action === "enter" ? !open.has(id) : action === "right")
  return { ...view, cursor: id, expanded }
}
