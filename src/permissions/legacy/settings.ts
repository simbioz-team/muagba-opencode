import { join } from "node:path"
import { readConfiguration } from "../../configuration/index.ts"
import schema from "./shell.schema.json" with { type: "json" }

type Expression = {source: string; flags?: string}
type Pattern = keyof typeof schema.properties.patterns.properties
type Settings = {
  dayExceptions: string[]
  location: {configs:string[]; agents:string[]; siblingConflicts:string[]; provision:string[]; pushRemote:string}
  secretName: string
  builtinReaders: string[]; secretExceptions: string[]; secretMessage: string
  delegatedLauncher: string; temporaryRoot: string; dataDirectory: string
  projectCommands: string[]; pytestPairs: string[]; pytestFlags: string[]
  diagnostics: Expression[]; patterns: Record<Pattern, Expression>
}

// Only shipped data. Never load command grants from the checkout being inspected.
const file = join(import.meta.dirname, "shell.yaml")
export const settings = readConfiguration(file, schema) as Settings
export const locationRules = settings.location
export function daytime(exception: string, night: boolean) {
  return !night && settings.dayExceptions.includes(exception)
}

export function secretRead(path: string) {
  const name = settings.secretName
  return path.split("/").some((part,i,parts) =>
    (part === name || part.startsWith(name+".")) &&
    (i !== parts.length-1 || !settings.secretExceptions.includes(part)))
}

export function secretArgument(command: string) {
  const name = settings.secretName
  for (let i = command.indexOf(name); i !== -1; i = command.indexOf(name,i+1)) {
    if (!settings.secretExceptions.some(suffix => command.startsWith(suffix,i) &&
      (command.length === i+suffix.length || command[i+suffix.length] === " "))) return true
  }
  return false
}

function compile({source, flags}: Expression, key: string) {
  try {
    const pattern = new RegExp(source, flags)
    if (pattern.test("")) throw new Error("empty match")
    return pattern
  } catch (error) {
    throw new Error(`${file}: ${key}: ${error}`)
  }
}

// The parser consumes these positional captures. A missing group must fail at
// load time, not silently drop an argument (for example a Git remote).
const captures: Partial<Record<Pattern, number>> = {
  chmod:1, gitReview:2, metadataList:1, ruff:3, pytestEnvironment:2, uvRun:4,
  inputFile:3, logList:1, stat:1, sedRead:2, gitConfig:1, lsRemote:1,
  python:3, unittest:1, testModule:1, worktreeAdd:1, timeout:1, remote:1,
}
export const rx = Object.fromEntries(Object.entries(settings.patterns).map(([key,value]) => {
  const pattern = compile(value, `patterns/${key}`)
  const count = captures[key as Pattern]
  if (count !== undefined && new RegExp(`(?:${pattern.source})|`,pattern.flags).exec("")!.length !== count+1)
    throw new Error(`${file}: patterns/${key}: expected ${count} captures`)
  return [key, pattern]
})) as Record<Pattern, RegExp>

// Generic inspection historically permits the configured secret samples.
// An exception at the end must not hide a protected parent directory.
export function protectedOperand(path: string) {
  const match = rx.protectedPath.exec(path)
  return !!match && !settings.secretExceptions.some(suffix =>
    path.slice(match.index) === suffix && match[0].startsWith(settings.secretName))
}
const diagnostics = settings.diagnostics.map((value, i) => {
  if (!value.source.startsWith("^") || !value.source.endsWith("$"))
    throw new Error(`${file}: diagnostics/${i}: expected a full command`)
  return compile(value, `diagnostics/${i}`)
})
export function simpleDiagnostic(command: string) {
  return diagnostics.some(pattern => pattern.test(command))
}
