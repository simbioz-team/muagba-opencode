import { isDeepStrictEqual } from "node:util"
import type { Configuration, ConfigurationValue } from "./reader.ts"

const privateFields = new Set(["command","env","input","inputs","secret","secrets","token","credentials","cwd"])

function mapping(value:ConfigurationValue|undefined): Configuration|undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value
}

function shown(value:ConfigurationValue|undefined): string {
  if (value === undefined) return "—"
  if (typeof value !== "string" && !Array.isArray(value)) return JSON.stringify(value)
  // Configuration may refer to a command, credential or local file. Show
  // names and identifiers, never free-form strings or command arguments.
  const identifier = /^[a-zA-Z0-9._/#:-]{1,100}$/
  if (typeof value === "string" && identifier.test(value)) return value
  if (Array.isArray(value) && value.every(item=>typeof item === "string" && identifier.test(item)))
    return `[${value.join(", ")}]`
  return "значение скрыто"
}

export function effectiveChanges(before: Configuration, after: Configuration) {
  const lines: string[] = []
  function compare(a: ConfigurationValue|undefined,b: ConfigurationValue|undefined,path: string[]) {
    if (isDeepStrictEqual(a,b)) return
    const name = path.join(".")
    if (path.some(part=>privateFields.has(part))) {
      lines.push(`${name}: изменилось; содержимое скрыто`)
      return
    }
    const left = mapping(a), right = mapping(b)
    if (left || right) {
      const keys = new Set([...Object.keys(left ?? {}),...Object.keys(right ?? {})])
      for (const key of [...keys].sort()) compare(left?.[key],right?.[key],[...path,key])
    } else {
      lines.push(`${name}: ${shown(a)} → ${shown(b)}`)
    }
  }
  compare(before,after,[])
  return lines
}
