import { ruleMatches } from "./night.ts"

const common = [
  "node *",
  "narta-mcp *",
  "git tag",
  // -- ends option parsing. gh api accepts exactly one endpoint after it.
  ...["actions/runs", "actions/jobs", "git/commits"].map(
    route => `gh api --method GET -- repos/*/${route}/*`,
  ),
]

const writes = [
  "git pull *",
  "install *",
  "./.opencode/heavy-slot -- docker run *",
  "./.claude/heavy-slot -- docker run *",
]

export function routineShell(writable: boolean) {
  return writable ? [...common, ...writes] : common
}

export function isRoutineShell(command: string, writable: boolean) {
  return routineShell(writable).some(pattern =>
    ruleMatches(pattern, command) || pattern === `${command} *`)
}
