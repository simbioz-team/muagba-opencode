import { createHash } from "node:crypto"
import { generated, permissionBlocks, permissionDocument, readPermissionRules, renderPermissions } from "../permissions-config.ts"
import type { Rule } from "../permissions.ts"
import { trustedDefault } from "./project-defaults.ts"
import { changed, ruleRows, SelectionError, subjectKey, type PickRows } from "./update-rows.ts"

// 0.7.0: contents between the brackets, or the two emitted blocks joined by LF.
const previous = "1b6d38e83c4ce5235e29e6cc8a455a4de37a73a79ea62766850959b91feb2675"
const original = "1ec02110e4e931b2a33424c927214ae8fad52e9560a87fdc7739b70572165553"
const basePolicy = "11a402924b83933d43963c6b4f139a08f281cc607a7bed8619297fb74a9b78de"
const baseCompiled = "9372fc58b2ab9b192b731a9f048136983cd5e760dbf104ad75eab44ecc8d7372"
const nativePolicy = "944298285d5940ae2d3d50b3926497db6875b806d069cc8285d516e46e9fef0f"
const nativeCompiled = "778aacf4c4ee93803f6a0070205678910296578c6f6b31e56478dcebe14ae006"
const routinePolicy = "f8017e4751a26bebbbd7bf81dfd32a242ffaf77e8c5252af4b837c602621b200"
const routineCompiled = "5cc852e24929fa0fb227571c8f1fd72bab5219ec9ae1958a987611fbeaf42a06"
const distributions = [original,previous,basePolicy,nativePolicy,routinePolicy]
const diagnosticsCompiled = "10d4d8e0a1b5bd4bbec2fa44847bc49a305cbb466910fdf583454f088d0a5af3"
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

function plan(text: string, template: string, known?: string, inspectOnly=false) {
  const current = inspect(text)
  const target = inspect(template)
  if (target.markers.length) return conflict()
  const {array, markers, comments, content} = current
  if (!markers.length) {
    if (!inspectOnly && (known === undefined ? !distributions.includes(legacyHash(content)) : hash(content) !== known)) return conflict()
    const eol = content.includes("\r\n") ? "\r\n" : "\n"
    const body = target.content.replace(/\r?\n/g, eol)
    const diff = changes(current.rules, target.rules, "permissions")
    return {sections:[{start:array.start,end:array.end,name:"База"}],currentHash:hash(content),
      installed:current.rules,text: text.slice(0, array.start) + body + text.slice(array.end),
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
    ? [compiled,legacyCompiled,diagnosticsCompiled,baseCompiled,nativeCompiled,routineCompiled].includes(legacyHash(prior)) ||
      (distributions.includes(legacyHash(target.content)) &&
        (prefix === next.prefix || previousPrefixes(target.content,overrides,eol).includes(prefix)) &&
        (suffix === next.suffix || legacyHash(suffix) === legacySuffix))
    : hash(prior) === known
  if (!verified && !inspectOnly) return conflict()

  const updated = text.slice(0, line(start.index)) + next.prefix.slice(0, next.prefix.lastIndexOf("\n") + 1) +
    cache + text.slice(line(end.index), line(tail.index)) + next.suffix + text.slice(finish)
  const diff = [
    ...changes(fragment(prefix), fragment(next.prefix), "База"),
    ...changes(fragment(suffix), fragment(next.suffix), "Запреты"),
  ]
  const updatedRules = inspect(updated).rules
  const compatible = !diff.length && JSON.stringify(current.rules) === JSON.stringify(updatedRules)
  const sections = [{start:start.index+start[0].length,end:cut,name:"База"},
    {start:tail.index+tail[0].length,end:line(last.index),name:"Границы"}]
  // With no history, offer only additions to a canonical subset. Never infer
  // ownership of extra rules, changed effects, comments or missing vetoes.
  const defaults = fragment(prefix)
  const expectedDefaults = fragment(next.prefix)
  let cursor = 0
  for (const rule of expectedDefaults)
    if (JSON.stringify(rule) === JSON.stringify(defaults[cursor])) cursor++
  const additionsOnly = !known && [original,basePolicy,nativePolicy,routinePolicy].includes(legacyHash(target.content)) &&
    suffix === next.suffix && defaults.length < expectedDefaults.length && cursor === defaults.length &&
    prefix === permissionBlocks(defaults,[],[],eol).prefix
  const overridesRanges=[{start:cut,end:line(end.index),name:"Подключения"},
    {start:end.index+end[0].length,end:line(tail.index),name:"Проект"}]
  return {sections,overridesRanges,currentHash:hash(prior),installed:[...defaults,...fragment(suffix)],text: updated, fingerprint: hash(managed), compatible, diff,additionsOnly}
}

// 0.7–0.8.0 omitted rules already provided by the project. Reconstruct the
// previous distribution only after verifying its entire original JSONC body.
function previousPrefixes(content:string, overrides:Rule[], eol:string) {
  const versions = [content]
  if (legacyHash(content) === routinePolicy) {
    const lines = content.split(/\r?\n/)
    for (const [offset,count] of [[193,4],[168,4],[149,4],[13,11]]) lines.splice(offset,count)
    const prior = lines.join("\n")
    if (legacyHash(prior) === nativePolicy) versions.push(prior)
  }
  content = versions.at(-1)!
  if (legacyHash(content) === nativePolicy) {
    // Reverse the four insertions between these two immutable deliveries.
    // Both sides are pinned, so a nearby edit cannot become a trusted base.
    const lines = content.split(/\r?\n/)
    for (const [offset,count] of [[157,7],[126,4],[104,8],[4,9]]) lines.splice(offset,count)
    const prior = lines.join("\n").replace('"effect": "ask"','"effect": "allow"')
    if (legacyHash(prior) === basePolicy) versions.push(prior)
  }
  const prefix = (body:string) => permissionBlocks(fragment(body),overrides,[],eol).prefix
  return versions.flatMap(body => {
    const old = body.replace(/    \/\/ Диагностика ресурсов и служб\.[\s\S]*?(?=    \{ "action": "shell", "resource": "cd \*")/,"")
    .replace(/^    \{ "action": "shell", "resource": "git (?:ls-tree|check-ignore) \*".*\r?\n/gm,"")
    return legacyHash(old) === previous || [basePolicy,nativePolicy,routinePolicy].includes(legacyHash(body))
      ? [prefix(body),prefix(old)] : []
  })
}

// Keep project rules, integration cache and markers outside all editable
// ranges. Within a range preserve each unselected object byte for byte.
function objects(body:string) {
  const prefix = '{"permissions":['
  const {syntax} = permissionDocument(prefix+body+"\n]}")
  const spans:{start:number;end:number;comma?:number}[] = []
  for (const token of syntax) {
    const offset = token.index-prefix.length
    if (offset<0 || offset>=body.length) continue
    if (token[0]==="{") spans.push({start:offset,end:0})
    if (token[0]==="}") spans.at(-1)!.end=offset+1
    if (token[0]===",") {
      const last = spans.at(-1)
      if (last?.end) last.comma=offset
    }
  }
  return spans
}

export function legacyMcpRemovals(path:string,text:string,remove:Set<string>) {
  const {array,content,rules}=inspect(text)
  const spans=objects(content)
  const {rows,byOriginal}=ruleRows(path,"MCP",rules,[],remove)
  for (const r of rows) if (changed(r)) r.conflict="удаление пользовательского правила MCP"
  function render(pick:PickRows) {
    let result=content
    for (const [i,span] of [...spans.entries()].reverse()) {
      const item=byOriginal(i)
      if (changed(item) && pick(item))
        result=result.slice(0,span.start)+result.slice(span.comma===undefined?span.end:span.comma+1)
    }
    const updated=text.slice(0,array.start)+result+text.slice(array.end)
    inspect(updated)
    return updated
  }
  return {rows:rows.filter(changed),render}
}

// Last match wins. Move managed path grants only across the preceding
// argument checks for the same program, keeping the order of both groups.
function orderPathGrants(rules:Rule[]) {
  for (const [i,rule] of rules.entries()) {
    if (rule.action !== "shell" || rule.effect !== "allow" || !trustedDefault(rule)) continue
    const prefix = rule.resource.split(" ",1)[0]+" "
    let at = i
    while (at && rules[at-1].action === "shell" && rules[at-1].effect === "ask" &&
        rules[at-1].resource.startsWith(prefix)) at--
    if (at !== i) {
      rules.splice(i,1)
      rules.splice(at,0,rule)
    }
  }
}

export function jsonRows(text:string,template:string,known?:string,baseline?:Rule[],remove=new Set<string>(),trusted=false) {
  const document = permissionDocument(text)
  // A layers-only update stores the fallback guard, not a JSONC baseline.
  if (!known) baseline = undefined
  const initial = !known && (!document.array || !text.slice(document.array.start,document.array.end).trim()) &&
    !Object.hasOwn(document.value,"permission")
  const source = text
  if (initial) {
    text = renderPermissions(source,[],[])
    known = plan(text,template,undefined,true).currentHash
    baseline = []
  }
  let current = plan(text,template,known,true)
  let edited = initial
  try { plan(text,template,known) } catch {
    // A previous revision can prove ownership of effect-only edits. An
    // unrecognised array, missing markers or changed subjects cannot.
    if (!known && !current.overridesRanges && current.installed.length) {
      text=renderPermissions(text,[],[])
      current=plan(text,template,undefined,true)
    } else if (!current.overridesRanges && !current.additionsOnly && (!known || !baseline || baseline.length!==current.installed.length ||
        baseline.some((r,i)=>r.action!==current.installed[i].action || r.resource!==current.installed[i].resource)))
      return conflict()
    edited = true
  }
  // Verify ownership against the original distribution before deriving the
  // managed defaults. A project's own wildcard remains an explicit decision.
  if (trusted) {
    const {rules,array,content} = inspect(template)
    if (rules[0]?.action !== "*" || rules[0].resource !== "*" || rules[0].effect !== "ask") return conflict()
    const ordered = rules.map((r):Rule=>r.effect==="ask" && trustedDefault(r) ? {...r,effect:"allow"} : r)
    orderPathGrants(ordered)
    for (const [i,span] of [...objects(content).entries()].reverse()) {
      if (ordered[i] === rules[i]) continue
      template = template.slice(0,array.start+span.start) + JSON.stringify(ordered[i]) +
        template.slice(array.start+span.end)
    }
    current = plan(text,template,current.currentHash,true)
  }
  const target = plan(current.text,template,current.fingerprint)
  const supplied = new Map(inspect(template).rules.map(r=>[subjectKey(r),r]))
  function argumentGuard(rule: Rule) {
    if (rule.action !== "shell" || rule.effect !== "allow" || !rule.resource.endsWith(" *")) return
    const key = subjectKey({...rule,resource:rule.resource.slice(0,-1)+"?*"})
    return supplied.get(key)?.effect === "ask" ? key : undefined
  }
  const local = current.overridesRanges ?? []
  const own = new Set(local.flatMap(s=>fragment(text.slice(s.start,s.end))).map(subjectKey))
  let patchOnly=remove.size>0 || text!==source && !initial || own.size>0
  const installed=new Set(current.installed.map(subjectKey))
  let offset=0
  const sections = [...current.sections,...local].map(({start,end,name},i)=>{
    const body = text.slice(start,end)
    const to = target.sections[i]
    const old = fragment(body)
    const here=new Set(old.map(subjectKey))
    let next = to ? fragment(current.text.slice(to.start,to.end)).filter(rule=>
      here.has(subjectKey(rule)) || !own.has(subjectKey(rule)) && !installed.has(subjectKey(rule))) :
      old.map(r=>{
        if (trustedDefault(r)) return r
        const replacement=supplied.get(subjectKey(r)) ?? r
        // A project override comes after the managed argument guard.
        // Converting it to a broad grant would shadow the guard.
        return argumentGuard(replacement) ? r : replacement
      })
    // An effect change may cross the generated deny boundary. Replace it
    // in place, without introducing a second rule or losing its priority.
    const wanted=new Set(next.map(subjectKey))
    if (to && old.some(r=>supplied.has(subjectKey(r)) && !wanted.has(subjectKey(r)))) {
      patchOnly=true
      next=[...old.map(r=>supplied.get(subjectKey(r)) ?? r),...next.filter(r=>!here.has(subjectKey(r)))]
      if (trusted) orderPathGrants(next)
    }
    const {rows,merge,byOriginal,preserved} = ruleRows("opencode.jsonc",name,old,next,remove)
    patchOnly ||= preserved || !to && rows.some(changed)
    if (!to) for (const r of rows) if (changed(r)) {
      edited=true
      r.conflict="замена пользовательского решения"
    }
    const guard = to ? baseline?.slice(offset,offset+old.length) ?? old : []
    offset+=old.length
    if (to && known && baseline) {
      if (guard.length!==old.length || guard.some((r,j)=>r.action!==old[j].action || r.resource!==old[j].resource))
        return conflict()
      for (const [j,r] of guard.entries()) {
        if (r.effect===old[j].effect) continue
        edited=true
        const item=byOriginal(j)
        item.before+=` (обязательная проверка: ${r.effect})`
      }
    }
    const spans = objects(body)
    function render(pick:PickRows) {
      if (!rows.some(r=>changed(r)&&pick(r))) return body
      const output = merge(pick)
      if (trusted && to && preserved) {
        // Extra managed entries prevent ruleRows from applying a reorder.
        // Never install a path grant that would then shadow a retained ask.
        const actual=output.map(item=>item.rule)
        orderPathGrants(actual)
        if (actual.some((rule,j)=>rule!==output[j].rule)) return conflict()
      }
      // Exact diagnostics are expressed as a prefix grant followed by an
      // extra-argument guard. Never introduce only the broad half.
      if (to) for (const [j,{rule,original}] of output.entries()) {
        if (original !== undefined) continue
        const key = argumentGuard(rule)
        if (!key) continue
        if (!output.slice(j+1).some(item=>subjectKey(item.rule)===key && item.rule.effect!=="allow"))
          throw new SelectionError("Вместе с разрешением команды выберите проверку дополнительных аргументов.")
      }
      if (!to) {
        let result=body
        for (const [j,span] of [...spans.entries()].reverse()) {
          const item=byOriginal(j)
          if (!changed(item) || !pick(item)) continue
          const replacement=item.after==="—"?"":JSON.stringify(next[j])
          const end=replacement || span.comma===undefined?span.end:span.comma+1
          result=result.slice(0,span.start)+replacement+result.slice(end)
        }
        if (JSON.stringify(fragment(result))!==JSON.stringify(output.map(x=>x.rule))) return conflict()
        return result
      }
      const eol = body.includes("\r\n")?"\r\n":"\n"
      const gaps = spans.map((s,i)=>body.slice(i ? spans[i-1].end : 0,s.start)
        .replace(/^(\s*),/,"$1"))
      const trailing = spans.at(-1)
      const tail = trailing ? body.slice(trailing.end).replace(/^(\s*),/,"$1") : body
      const parts = output.map(({rule,original})=>original===undefined ?
        eol+"    "+JSON.stringify(rule) : gaps[original]+body.slice(spans[original].start,spans[original].end))
      const result = parts.join(",")+(parts.length?",":"")+tail
      if (JSON.stringify(fragment(result))!==JSON.stringify(output.map(x=>x.rule))) return conflict()
      return result
    }
    function approved(pick:PickRows) {
      return to ? merge(pick).map(({rule,original})=>original===undefined ? rule : guard[original]) : []
    }
    return {start,end,rows,render,approved}
  })
  sections.sort((a,b)=>a.start-b.start)
  const rows = sections.flatMap(s=>s.rows.filter(r=>!local.some(l=>l.start===s.start) || changed(r)))
  if (edited) for (const item of rows) if (changed(item) && !initial) item.conflict ??=
    current.additionsOnly ? "правило отсутствует в проекте; проверьте расширение прав" :
    "в управляемом блоке есть ручные изменения"
  function render(pick:PickRows) {
    if (!rows.some(r=>changed(r)&&pick(r))) return source
    if (initial) {
      if (!sections.at(-1)!.rows.filter(changed).every(pick))
        throw new SelectionError("При первом добавлении permissions выберите все строки раздела «Границы».")
      if (!patchOnly && rows.every(pick)) return current.text
    }
    if (!patchOnly && (!edited || current.additionsOnly) && rows.filter(changed).every(pick)) return current.text
    let result = text
    for (const section of sections.toReversed())
      result = result.slice(0,section.start)+section.render(pick)+result.slice(section.end)
    return result
  }
  return {rows,render,edited,initial,compatible:current.compatible && !edited,diff:current.diff,
    snapshot:(result:string,pick:PickRows)=>{
      const actual=plan(result,template,known,true)
      const rules=sections.flatMap(s=>s.approved(pick))
      if (rules.length!==actual.installed.length || rules.some((r,i)=>
        r.action!==actual.installed[i].action || r.resource!==actual.installed[i].resource)) return conflict()
      return {rules,fingerprint:actual.currentHash}
    }}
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
