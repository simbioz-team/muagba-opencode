import { posix } from "node:path"
import { spawnSync } from "node:child_process"

// Git wildmatch works on bytes. Node and OpenCode implement different glob
// dialects (notably for escapes, dot files and POSIX character classes).
const classes: Record<string,string> = {
  alnum:"a-zA-Z0-9", alpha:"a-zA-Z", blank:" \\t", cntrl:"\\x00-\\x1f\\x7f",
  digit:"0-9", graph:"\\x21-\\x7e", lower:"a-z", print:"\\x20-\\x7e",
  punct:"\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e",
  space:"\\x09-\\x0d ", upper:"A-Z", xdigit:"0-9a-fA-F",
}
const bytes = (s:string) => Buffer.from(s).toString("latin1")

// Keep all reachable offsets instead of backtracking through multiple stars.
function wildmatch(pattern:string, file:string, glob:boolean) {
  const path = bytes(file)
  let offsets = new Set([0])
  const tokens = /\\.|(?:^|(?<=\/))\*\*\/|\*+|\[(?:[!^]?\]|\\.|\[:[a-z]+:\]|[^\\\]])(?:\\.|\[:[a-z]+:\]|[^\\\]])*\]|./gs
  for (const [token] of bytes(pattern).matchAll(tokens)) {
    if (!offsets.size) return false
    const next = new Set<number>()
    if (token.startsWith("*")) {
      if (glob && token === "**/") for (const i of offsets) next.add(i)
      for (const i of offsets) {
        if (token.endsWith("/")) {
          if (path[i] === "/") next.add(i+1)
        } else next.add(i)
        if (i < path.length && (!glob || token !== "*" || path[i] !== "/")) offsets.add(i+1)
      }
    } else {
      let group: RegExp | undefined
      if (token.startsWith("[") && token.length > 1) {
        // A backslash quotes one byte in Git; it cannot start a JS class like \w.
        const source = token.replace(/\\(.)/gs,(_,c)=>"\\x"+c.charCodeAt(0).toString(16).padStart(2,"0"))
          .replace(/^\[!/, "[^").replace(/^(\[\^?)\]/, "$1\\]")
          .replace(/\[:([a-z]+):\]/g, (_,name)=>Object.hasOwn(classes,name) ? classes[name] : "")
        try { group = new RegExp(source) } catch { return false }
      }
      for (const i of offsets) {
        if (i === path.length || (glob && path[i] === "/" && token !== "/")) continue
        if (group ? group.test(path[i]) : token === "?" || token.at(-1) === path[i]) next.add(i+1)
      }
    }
    offsets = next
  }
  return offsets.has(path.length)
}

// Check attributes in the working tree, including files not yet in the index.
function attributesMatch(cwd:string|undefined, file:string, condition:string) {
  const result = spawnSync("git",["check-attr","-z","--all","--",file],
    {cwd,encoding:"utf8",timeout:1500})
  if (result.status !== 0) return undefined
  const fields = result.stdout.split("\0")
  const attributes = new Map<string,string>()
  for (let i=0; i+2<fields.length; i+=3) attributes.set(fields[i+1],fields[i+2])
  return condition.split(" ").every(term=>{
    if (term.startsWith("!")) return !attributes.has(term.slice(1))
    if (term.startsWith("-")) return attributes.get(term.slice(1)) === "unset"
    const equal = term.indexOf("=")
    return equal < 0 ? attributes.get(term) === "set" :
      attributes.get(term.slice(0,equal)) === term.slice(equal+1)
  })
}

// Only used to check restrictions. Never issue a grant based on a pathspec.
export function gitPaths(prefix:string, operand:string, cwd?:string) {
  const magic = /^:\(([^)]*)\)/.exec(operand)
  const flags = magic?.[1].split(",") ?? []
  const short = magic ? "" : /^:[/!^]*:?/.exec(operand)?.[0] ?? ""
  const exclude = flags.includes("exclude") || /[!^]/.test(short)
  const path = operand.slice((magic?.[0] ?? short).length)
  const normalized = posix.normalize(path).replace(/\/$/, "")
  const directory = /\/\.?$/.test(path)
  const literal = flags.includes("literal")
  const ignoreCase = flags.includes("icase")
  const attr = flags.find(flag=>flag.startsWith("attr:"))?.slice(5)
  const fold = (s:string) => ignoreCase ? s.toLowerCase() : s
  const matches = (rule:string) => {
    if (!rule.startsWith(prefix+" ")) return false
    const target = rule.slice(prefix.length+1)
    const file = fold(target)
    const pattern = ignoreCase ? fold(normalized).replaceAll("[:upper:]","[:lower:]") : normalized
    const selected = pattern === "." || file.startsWith(pattern+"/") ||
      (!directory && (file === pattern || (!literal && wildmatch(pattern,file,flags.includes("glob")))))
    if (!selected || !attr) return selected
    return attributesMatch(cwd,target,attr) ?? !exclude
  }
  // For a policy wildcard, keep the conservative intersection of the two
  // patterns. For a concrete policy path use the exact Git matcher above.
  const glob = normalized === "." ? "*" : literal ? normalized :
    normalized.replace(/\\(.)/g,"$1").replace(/\*\*\/|\[.*\]|\?|\{.*\}/g, "*").replace(/\*+/g, "*")
  const patterns = exclude ? [] : [`${prefix} ${glob}`]
  if (!exclude && !glob.includes("*")) patterns.push(`${prefix} ${glob}/*`)
  return {patterns, ignoreCase, matches, exclude}
}
