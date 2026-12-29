import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Rule } from "./permissions.ts"

export const generated = {
  defaults: "muagba:начало базовых разрешений",
  boundaries: "muagba:начало обязательных запретов",
  end: "muagba:конец",
}

// Keep offsets so the original project settings and comments can be copied
// verbatim. Only comments and structural trailing commas are removed for JSON.parse.
function document(text: string) {
  const tokens = [...text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}\[\],:]|[^\s{}\[\],:"/]+/g)]
  const syntax = tokens.filter(token => !token[0].startsWith("/"))
  const blank = new Set(tokens.filter(token => token[0].startsWith("/")))
  for (const [i, token] of syntax.entries()) {
    if (token[0] === "," && /^[}\]]$/.test(syntax[i + 1]?.[0] ?? "")) blank.add(token)
  }
  let clean = text
  for (const token of tokens.toReversed()) {
    if (blank.has(token)) clean = clean.slice(0, token.index) + token[0].replace(/[^\r\n]/g, " ") +
      clean.slice(token.index + token[0].length)
  }
  const value = JSON.parse(clean.replace(/^\uFEFF/, " ")) as unknown
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSONC object")
  let depth = 0
  let array: { start: number; end: number } | undefined
  for (const [i, token] of syntax.entries()) {
    if (depth === 1 && token[0].startsWith('"') && syntax[i + 1]?.[0] === ":" && JSON.parse(token[0]) === "permissions") {
      if (array || syntax[i + 2]?.[0] !== "[") throw new Error("expected one top-level permissions array")
      const start = syntax[i + 2].index + 1
      let nested = 0
      for (const item of syntax.slice(i + 3)) {
        if (item[0] === "]" && nested === 0) { array = { start, end: item.index }; break }
        if (item[0] === "[") nested++
        if (item[0] === "]") nested--
      }
    }
    if (/^[{\[]$/.test(token[0])) depth++
    if (/^[}\]]$/.test(token[0])) depth--
  }
  return { value: value as Record<string, unknown>, syntax, array, tokens }
}

export { document as permissionDocument }

// Explicit factory reset only. Keep comments and settings outside the replaced arrays.
export function resetPermissionArrays(text:string, template:string) {
  const {syntax,array,value}=document(text)
  const target=document(template).array!
  const body=template.slice(target.start,target.end)
  const edits:{start:number;end:number;body:string}[]=[]
  if (array) edits.push({...array,body})
  else {
    const start=syntax[0].index+1
    edits.push({start,end:start,body:`\n  "permissions":[${body}]${Object.keys(value).length?",":""}\n`})
  }
  const stack:string[]=[]
  for (const [i,t] of syntax.entries()) {
    if (t[0]==="}" || t[0]==="]") stack.pop()
    if (t[0]!=="{" && t[0]!=="[") continue
    const key=syntax[i-1]?.[0]===":" ? JSON.parse(syntax[i-2][0]) : ""
    if (stack.length===3 && stack[1]==="agents" && key==="permissions") {
      if (t[0]!=="[") throw Error("Ожидался массив разрешений агента")
      let level=1
      for (let j=i+1;j<syntax.length;j++) {
        if (syntax[j][0]==="[") level++
        if (syntax[j][0]==="]" && --level===0) {
          edits.push({start:t.index+1,end:syntax[j].index,body:""})
          break
        }
      }
    }
    stack.push(key)
  }
  for (const edit of edits.sort((a,b)=>b.start-a.start))
    text=text.slice(0,edit.start)+edit.body+text.slice(edit.end)
  const result=document(text).value
  for (const agent of Object.values(result.agents ?? {}))
    if (agent?.permissions!==undefined && (!Array.isArray(agent.permissions) || agent.permissions.length))
      throw Error("Не удалось очистить разрешения агента")
  return text
}

export function readPermissionRules(text: string): Rule[] | undefined {
  const list = document(text).value.permissions
  if (list === undefined) return
  if (!Array.isArray(list) || list.some(rule =>
    !rule || typeof rule.action !== "string" || !rule.action.trim() ||
    typeof rule.resource !== "string" || !["allow", "ask", "deny"].includes(rule.effect)))
    throw new Error("invalid permissions list")
  return list.map(({action, resource, effect}) => ({action, resource, effect}))
}

export type PermissionSource = { name: string; rules: Rule[] }
const ruleKey = ({action, resource, effect}: Rule) => JSON.stringify([action, resource, effect])

export function hasCompiledPermissions(file: string) {
  const stat = lstatSync(file,{throwIfNoEntry:false})
  if (!stat?.isFile()) return false
  const text = readFileSync(file,"utf8")
  if (!text.includes(`// ${generated.defaults}`)) return false
  const {array} = document(text)
  return !!array && text.slice(array.start,array.end).includes(`// ${generated.boundaries}`)
}

function stripBlock(content: string, marker: string) {
  const lines = content.split(/\r?\n/)
  const start = lines.findIndex(line => line.trim() === `// ${marker}`)
  if (start < 0) return content
  const end = lines.findIndex((line, i) => i > start && line.trim() === `// ${generated.end}`)
  if (end < 0 || lines.slice(start + 1, end).some(line =>
    line.trim() === `// ${generated.defaults}` || line.trim() === `// ${generated.boundaries}`))
    throw new Error("incomplete managed permissions block")
  return lines.filter((_, i) => i < start || i > end).join(content.includes("\r\n") ? "\r\n" : "\n")
}

// Named integration entries in the old generated block are only a cache; a
// detached/renamed integration must not get those grants from a tracked file.
export function readIntegrationPermissionLayers(text: string) {
  const {array} = document(text)
  if (!array) return {project: [], cached: []}
  const content = text.slice(array.start, array.end)
  const projectContent = stripBlock(stripBlock(content, generated.defaults), generated.boundaries)
  const parse = (value: string) => readPermissionRules(`{"permissions":[${value}\n]}`) ?? []
  const lines = content.split(/\r?\n/)
  const start = lines.findIndex(line => line.trim() === `// ${generated.defaults}`)
  const end = lines.findIndex((line, i) => i > start && line.trim() === `// ${generated.end}`)
  const block = start >= 0 ? lines.slice(start + 1, end) : []
  const extension = block.findIndex(line => /^\s*\/\/ (?:MCP |Плагин )/.test(line))
  return {project: parse(projectContent), cached: extension < 0 ? [] : parse(block.slice(extension).join("\n"))}
}

export function permissionBlocks(base: Rule[], localRules: Rule[], extensions: PermissionSource[], eol: string) {
  const localKeys = new Set(localRules.map(ruleKey))
  // Template bans run after local rules. Keep its explicit file exceptions,
  // which follow those bans in the template.
  const denyIndex = base.findIndex(rule => rule.effect === "deny")
  const split = denyIndex === -1 ? base.length : denyIndex
  const defaults = [{name: "Шаблон MUAGBA", rules: base.slice(0, split)}, ...extensions]
  const seen = new Set(localKeys)
  const body: string[] = []
  // Walk from highest to lowest precedence before dropping repeated rules.
  for (const {name, rules} of defaults.toReversed()) {
    const lines: string[] = []
    for (const rule of rules.toReversed()) {
      if (seen.has(ruleKey(rule))) continue
      seen.add(ruleKey(rule))
      lines.unshift(`    ${JSON.stringify(rule)},`)
    }
    if (lines.length) body.unshift(`    // ${name.replace(/[\r\n\u2028\u2029]/g, " ")}`, ...lines)
  }
  const prefix = [`    // ${generated.defaults}`, ...body, `    // ${generated.end}`].join(eol)
  const suffix = [`    // ${generated.boundaries}`,
    ...base.slice(split).map(rule => `    ${JSON.stringify(rule)},`), `    // ${generated.end}`].join(eol)
  return {prefix, suffix}
}

export function renderPermissions(project: string, base: Rule[], extensions: PermissionSource[]) {
  const {syntax, array} = document(project)
  readPermissionRules(project)
  const eol = project.includes("\r\n") ? "\r\n" : "\n"
  const prior = array ? project.slice(array.start, array.end) : ""
  const local = stripBlock(stripBlock(prior, generated.defaults), generated.boundaries)
  const localRules = readPermissionRules(`{"permissions":[${local}\n]}`) ?? []
  const {prefix, suffix} = permissionBlocks(base, localRules, extensions, eol)
  const projectPart = local.trim()
    ? local.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd()
    : ""
  const entries = document(`{"permissions":[${projectPart}\n]}`).syntax
  // Add a separator before the generated tail without moving a trailing comment.
  const tail = entries.at(-3)!
  let own = projectPart
  if (localRules.length && tail[0] !== ",") {
    const offset = tail.index - '{"permissions":['.length + tail[0].length
    own = own.slice(0, offset) + "," + own.slice(offset)
  }
  if (own && !/^\s/.test(own)) own = "    " + own
  const content = [prefix, own, suffix].filter(Boolean).join(eol)
  if (array) return project.slice(0, array.start) + eol + content + eol + "  " + project.slice(array.end)
  const closing = syntax.at(-1)!
  const previous = syntax.at(-2)!
  const comma = previous[0] === "{" || previous[0] === "," ? "" : ","
  const position = previous.index + previous[0].length
  const withComma = project.slice(0, position) + comma + project.slice(position, closing.index)
  return withComma + `${eol}  "permissions": [${eol}${content}${eol}  ]${eol}` + project.slice(closing.index)
}

export function syncPermissions(file: string, template: string, sources: PermissionSource[]) {
  const stat = lstatSync(file, {throwIfNoEntry:false})
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) throw new Error("unsafe project opencode.jsonc path")
  const previous = readFileSync(file, "utf8")
  const base = readPermissionRules(template)
  if (!base) throw new Error("template has no permissions")
  const next = renderPermissions(previous, base, sources)
  if (next === previous) return false
  const temporary = mkdtempSync(join(dirname(file), ".muagba-config-"))
  const draft = join(temporary, "opencode.jsonc")
  try {
    writeFileSync(draft, next, {flag:"wx", mode:stat.mode & 0o777})
    const current = lstatSync(file)
    if (current.ino !== stat.ino || current.dev !== stat.dev || readFileSync(file, "utf8") !== previous)
      throw new Error("project opencode.jsonc changed during permission sync")
    renameSync(draft, file)
    return true
  } finally {
    if (lstatSync(draft, {throwIfNoEntry:false})) unlinkSync(draft)
    rmdirSync(temporary)
  }
}
