import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { parseConfiguration, validateConfiguration } from "../configuration/index.ts"
import { coordinatorGrant, readSafeImage } from "../configuration/update-store.ts"
import type { Scope } from "../usage.ts"

const session = { type: "string", pattern: "^ses_[A-Za-z0-9]+$" }
const schema = {
  type: "object", required: ["sender", "targets"], additionalProperties: false,
  properties: {
    sender: session,
    targets: {
      type: "object", minProperties: 2, maxProperties: 2,
      propertyNames: { pattern: "^T-[0-9]+$" }, additionalProperties: session,
    },
  },
}

function destination(main: string, sender: string, task: string) {
  const { text, mode } = readSafeImage(main, coordinatorGrant)
  if (!text || mode !== 0o600 ||
      spawnSync("git", ["check-ignore", "-q", "--", coordinatorGrant], {cwd:main}).status !== 0)
    throw new Error(`${coordinatorGrant}: требуется локальный файл владельца с правами 0600 вне Git`)
  const grant = parseConfiguration(text, coordinatorGrant)
  validateConfiguration(grant, schema, coordinatorGrant)
  const targets = grant.targets as Record<string, string>
  if (sender !== grant.sender || !Object.hasOwn(targets, task) ||
      new Set([sender, ...Object.values(targets)]).size !== 3)
    throw new Error(`${coordinatorGrant}: нет однозначного назначения штаба и адресата`)
  return targets[task]
}

type Primary = {
  id: string; parentID?: string; location?: { directory?: string }
  time?: { archived?: number }
}

export async function coordinatorMessage(
  input: Scope & {prompt?: string}, sender: string, main: string, root: string,
  service: {
    managed: () => boolean
    session: (id: string) => Promise<Primary>
    worktrees: () => string[]
    checkRun: (scope: Scope, session: string) => void
    prompt: (message: {sessionID: string; id: string; text: string}) => Promise<unknown>
  },
) {
  if (!service.managed() || !input.prompt?.trim()) throw new Error("Expected managed mode and a command")
  const sessionID = destination(main, sender, input.task)
  const [from, to] = await Promise.all([service.session(sender), service.session(sessionID)])
  const trees = service.worktrees()
  if (from.id !== sender || to.id !== sessionID || from.parentID || to.parentID ||
      from.time?.archived || to.time?.archived || from.location?.directory !== root ||
      !trees.includes(root) || !to.location?.directory || !trees.includes(to.location.directory))
    throw new Error("Expected assigned primary sessions in project worktrees")

  // Recheck authority after asynchronous lookups. A message never takes over
  // the recipient's run, consumes a worker slot or acts as an acceptance.
  service.checkRun(input, sessionID)
  if (!service.managed() || destination(main, sender, input.task) !== sessionID)
    throw new Error("Coordinator assignment changed")
  const id = "msg_" + randomUUID().replaceAll("-", "").slice(0, 26)
  const text = `MUAGBA · поручение штаба ${sender} для ${input.task}. Действуй в рамках своей задачи. ` +
    `Для решений владельца требуется отдельное подтверждение.\n\n${input.prompt}`
  try {
    await service.prompt({sessionID, id, text})
  } catch {
    throw new Error(`Доставка ${id} не подтверждена. Перед повтором сверьте историю ${sessionID}.`)
  }
  return {sessionID, dispatch:id, state:"sent"}
}
