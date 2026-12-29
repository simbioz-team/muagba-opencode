export const journalKey = "muagba-journal"
export const journalAfterCompaction =
  "После сжатия перечитай последнюю запись в `docs/journal/` — " +
  "что сделано, что осталось, следующий шаг — и продолжи с него."

export function journalNotice(thousands: number) {
  return `Контекст вырос до ~${thousands}k токенов. ` +
    "Обнови `docs/journal/`: что сделано, что осталось, следующий шаг."
}

// OpenCode wraps an instruction differently on first delivery and replacement.
// Never skip a combined update: another source could change the assignment.
export function isJournalNotice(row: Record<string, any>) {
  const source = `api/${journalKey}`
  const { notice, instructionSources: sources, instructionDelta: delta } = row.metadata ?? {}
  if (row.type !== "system" || notice !== "instructions" ||
      !Array.isArray(sources) || sources.length !== 1 || sources[0] !== source ||
      !delta || Object.keys(delta).length !== 1 || !/^[a-f0-9]{64}$/.test(delta[source]) ||
      typeof row.text !== "string") return false
  const prefix = `The context under "${journalKey}" changed and supersedes the previous value:\n`
  const text = row.text.startsWith(prefix) ? row.text.slice(prefix.length) : row.text
  const amount = text.match(/~(\d+)k/)?.[1]
  const value = amount ? journalNotice(Number(amount)) : journalAfterCompaction
  return text === `<context key="${journalKey}">\n${value}\n</context>`
}
