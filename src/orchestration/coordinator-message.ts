import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { coordinatorGrant, parseConfiguration, readCoordinatorGrant, validateConfiguration } from "../configuration/index.ts"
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
  const { text, mode } = readCoordinatorGrant(main)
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
    checkTree: (main: string, directory: string) => void
    withTarget: <T>(scope: Scope, session: string, send: () => T) => T
    prompt: (message: {sessionID: string; id: string; text: string}) => Promise<unknown>
  },
) {
  if (!service.managed() || !input.prompt?.trim()) throw new Error("Expected managed mode and a command")
  const sessionID = destination(main, sender, input.task)
  const [from, to] = await Promise.all([service.session(sender), service.session(sessionID)])
  if (from.id !== sender || to.id !== sessionID || from.parentID || to.parentID ||
      from.time?.archived || to.time?.archived || from.location?.directory !== root ||
      !to.location?.directory)
    throw new Error("Expected assigned primary sessions in project worktrees")

  service.checkTree(main, root)
  service.checkTree(main, to.location.directory)
  const id = "msg_" + randomUUID().replaceAll("-", "").slice(0, 26)
  const text = `MUAGBA · поручение штаба ${sender} для ${input.task}. Действуй в рамках своей задачи. ` +
    `Для решений владельца требуется отдельное подтверждение.\n\n${input.prompt}`
  // Start the handoff under the same lock as coordinator transfers. Await
  // the response outside the lock and never retry an uncertain delivery.
  await service.withTarget(input, sessionID, () => {
    if (!service.managed() || destination(main, sender, input.task) !== sessionID)
      throw new Error("Coordinator assignment changed")
    return deliver()
  })
  return {sessionID, dispatch:id, state:"sent"}

  async function deliver() {
    try {
      await service.prompt({sessionID, id, text})
    } catch {
      throw new Error(`Доставка ${id} не подтверждена. Перед повтором сверьте историю ${sessionID}.`)
    }
  }
}
