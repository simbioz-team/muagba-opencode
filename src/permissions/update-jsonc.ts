import { createHash } from "node:crypto"
import { generated, permissionBlocks, permissionDocument, readPermissionRules } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"

// 0.7.0: contents between the brackets, or the two emitted blocks joined by LF.
const original = "1b6d38e83c4ce5235e29e6cc8a455a4de37a73a79ea62766850959b91feb2675"
const compiled = "a217b6e1b77c15848c55b89d7f62a643f75bc22499c5df4245f913f72fe91067"
// v0.6.1 has the same generated prefix and six additional push vetoes.
const legacySuffix = "673e440da2788aa9d23a5e4dc45394d40dd86023a273ea482bc6d97abea0aa46"
const legacyCompiled = "acca95d5b5977a8951fc134dae5bb9950c479b77f0dc57e46260ced331d9c165"
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const legacyHash = (value: string) => hash(value.replaceAll("\r\n", "\n"))
const conflict = (): never => { throw new Error("opencode.jsonc: неизвестный формат или изменены блоки разрешений MUAGBA") }

function inspect(text: string) {
  const {array, value, syntax, tokens} = permissionDocument(text)
  const rules = readPermissionRules(text)
  if (!array || !rules || Object.hasOwn(value, "permission")) return conflict()
  const keys = new Set<string>()
  for (const [i, token] of syntax.entries()) {
    if (token[0] === "," && ["[", "{"].includes(syntax[i - 1]?.[0])) conflict()
    if (token.index < array.start || token.index >= array.end) continue
    if (token[0] === "{") keys.clear()
    if (syntax[i + 1]?.[0] !== ":") continue
    const key = JSON.parse(token[0])
    if (keys.has(key) || !["action", "resource", "effect"].includes(key)) conflict()
    keys.add(key)
  }
  const comments = tokens.filter(t => t[0].startsWith("//"))
  const markers = comments.filter(t => /^\/\/\s*muagba:/i.test(t[0]))
  const content = text.slice(array.start, array.end)
  // The legacy reader splits lines, so even a marker hidden in a multiline
  // comment would make the two readers disagree about ownership.
  if (content.split(/\r?\n/).filter(line => /^\s*\/\/\s*muagba:/i.test(line)).length !== markers.length)
    conflict()
  return {array, content, rules, comments, markers}
}

function changes(before: Rule[], after: Rule[], section: string) {
  const old = before.map(rule => JSON.stringify(rule))
  const next = after.map(rule => JSON.stringify(rule))
  const diff: string[] = []
  let i = 0, j = 0
  while (i < old.length || j < next.length) {
    if (old[i] === next[j]) { i++; j++; continue }
    if (j === next.length || (i < old.length && !next.includes(old[i], j)))
      diff.push(`- ${section} #${i + 1} ${old[i++]}`)
    else
      diff.push(`+ ${section} #${j + 1} ${next[j++]}`)
  }
  return diff
}

const fragment = (body: string) => readPermissionRules(`{"permissions":[${body}\n]}`)!

function plan(text: string, template: string, known?: string) {
  const current = inspect(text)
  const target = inspect(template)
  if (target.markers.length) return conflict()
  const {array, markers, comments, content} = current
  if (!markers.length) {
    if (known === undefined ? legacyHash(content) !== original : hash(content) !== known) return conflict()
    const eol = content.includes("\r\n") ? "\r\n" : "\n"
    const body = target.content.replace(/\r?\n/g, eol)
    const diff = changes(current.rules, target.rules, "permissions")
    return {installed:current.rules,text: text.slice(0, array.start) + body + text.slice(array.end),
      fingerprint: hash(body), compatible: !diff.length, diff}
  }

  const expected = [generated.defaults, generated.end, generated.boundaries, generated.end]
  if (markers.length !== expected.length || markers.some((m, i) =>
    m.index < array.start || m.index >= array.end || m[0] !== `// ${expected[i]}`)) return conflict()
  const [start, end, tail, last] = markers
  const line = (index: number) => text.lastIndexOf("\n", index - 1) + 1
  const finish = last.index + last[0].length
  if (line(start.index) < array.start || markers.some(m => text.slice(line(m.index), m.index) !== "    "))
    return conflict()
  if (fragment(text.slice(array.start, line(start.index))).length ||
      fragment(text.slice(finish, array.end)).length) return conflict()

  const headers = comments.filter(c => c.index > start.index && c.index < end.index &&
    /^\/\/ (MCP |Плагин )/.test(c[0]))
  const block = text.slice(start.index, end.index)
  if (block.split(/\r?\n/).filter(s => /^\s*\/\/ (MCP |Плагин )/.test(s)).length !== headers.length)
    return conflict()
  const integration = headers[0]
  const cut = line(integration?.index ?? end.index)
  if (integration && !/^[ \t]*$/.test(text.slice(cut, integration.index))) return conflict()
  const cache = text.slice(cut, line(end.index))
  const local = text.slice(end.index + end[0].length, line(tail.index))
  const overrides = [...fragment(cache), ...fragment(local)]
  const prefix = text.slice(line(start.index), cut) + text.slice(line(end.index), end.index + end[0].length)
  const suffix = text.slice(line(tail.index), finish)
  const prior = prefix + "\n" + suffix
  const eol = prefix.includes("\r\n") ? "\r\n" : "\n"
  const next = permissionBlocks(target.rules, overrides, [], eol)
  const managed = next.prefix + "\n" + next.suffix
  // renderPermissions omits defaults already supplied by local rules. Only
  // reconstruct such a baseline from a verified copy of the old distribution.
  const verified = known === undefined
    ? [compiled,legacyCompiled].includes(legacyHash(prior)) ||
      (legacyHash(target.content) === original && prefix === next.prefix &&
        (suffix === next.suffix || legacyHash(suffix) === legacySuffix))
    : hash(prior) === known
  if (!verified) return conflict()

  const updated = text.slice(0, line(start.index)) + next.prefix.slice(0, next.prefix.lastIndexOf("\n") + 1) +
    cache + text.slice(line(end.index), line(tail.index)) + next.suffix + text.slice(finish)
  const diff = [
    ...changes(fragment(prefix), fragment(next.prefix), "База"),
    ...changes(fragment(suffix), fragment(next.suffix), "Запреты"),
  ]
  const updatedRules = inspect(updated).rules
  const compatible = !diff.length && JSON.stringify(current.rules) === JSON.stringify(updatedRules)
  return {installed:[...fragment(prefix),...fragment(suffix)],text: updated, fingerprint: hash(managed), compatible, diff}
}

export function installedRules(text:string,template:string,known?:string) {
  return plan(text,template,known).installed
}

export function planJsonc(text: string, template: string, known?: string):
  {text: string; fingerprint: string; compatible: boolean; diff: string[]} {
  try {
    const result = plan(text,template,known)
    return {text:result.text,fingerprint:result.fingerprint,compatible:result.compatible,diff:result.diff}
  } catch {
    // JSON.parse diagnostics may include excerpts from private project settings.
    return conflict()
  }
}
