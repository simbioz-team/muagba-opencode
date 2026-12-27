import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { ConfigurationDefinition } from "../configuration/index.ts"
import type { ConfigurationSetup } from "../configuration/setup.ts"

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8")
const exists = (root: string, path: string) => lstatSync(join(root, path), { throwIfNoEntry: false })

function checksSetup(root: string): ConfigurationSetup {
  const launcher = read("./check.sh")
  const current = exists(root, ".opencode/check.sh")
  // An exact launcher with no manifest can be left by an interrupted first
  // setup. A pre-existing project script or profile requires explicit migration.
  const sameLauncher = current?.isFile() && readFileSync(join(root, ".opencode/check.sh"), "utf8") === launcher
  if (exists(root, ".muagba/manifest.json") || exists(root, ".claude/check.sh")
      || (current && !sameLauncher)
      || (!sameLauncher && (exists(root, ".muagba/checks") || exists(root, ".muagba/defaults/checks")))) {
    return { definitions: [] }
  }
  const profiles: Record<string, Pick<ConfigurationDefinition, "description" | "example" | "schemaVersion">> =
    JSON.parse(read("./profile-files.json"))
  const schema = JSON.parse(read("./schema.json"))
  const resolverPath = ".opencode/plugin-root"
  const resolver = exists(root, resolverPath)
  const resolverTemplate = read(`../../template/${resolverPath}`)
  if (resolver) {
    const known: string[] = JSON.parse(read("../../sync/history.json"))[resolverPath] ?? []
    if (!resolver.isFile() || !(resolver.mode & 0o100)
        || !known.includes(createHash("sha256").update(readFileSync(join(root, resolverPath))).digest("hex"))) {
      throw new Error(`${resolverPath}: отличается от штатного; нужен совместимый резолвер`)
    }
  }
  return {
    definitions: Object.entries(profiles).map(([name, definition]) => ({
      ...definition,
      path: `checks/${name}.yaml`,
      defaults: read(`./defaults/${name}.yaml`),
      schema: schema.$defs[name],
    })),
    entryPoints: [
      { path: ".opencode/check.sh", text: launcher, mode: 0o755 },
      ...(!resolver ? [{
        path: resolverPath, text: resolverTemplate, mode: 0o755,
      }] : []),
    ],
  }
}

export function withChecksSetup<T>(root: string, install: (setup: ConfigurationSetup) => T): T {
  let git: string
  try {
    git = execFileSync(
      "git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
  } catch (error) {
    if (!exists(root, ".git") && (error as {status?: number}).status === 128) return install(checksSetup(root))
    throw error
  }
  const [top, tree, project] = git.trimEnd().split("\n").map(path => realpathSync(path))
  if (top !== realpathSync(root)) throw new Error("Укажите корень рабочего дерева Git")

  const locks: number[] = []
  try {
    for (const dir of new Set([project, tree])) {
      const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      locks.push(fd)
      const info = fstatSync(fd)
      if (info.uid !== process.getuid?.() || info.mode & 0o002) throw new Error(`${dir}: небезопасный каталог Git`)
      // flock locks the open file description inherited by the child. Keeping
      // our descriptor open retains the lock across the synchronous setup.
      const result = spawnSync("flock", ["--exclusive", "--nonblock", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
      })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`${dir}: уже выполняется проверка или обновление профиля`)
    }
    if (exists(tree, "muagba-checks-pending.json")) {
      throw new Error("Незавершённое обновление профиля проверок; сначала выполните checks.update recover")
    }
    return install(checksSetup(root))
  } finally {
    for (const fd of locks.reverse()) closeSync(fd)
  }
}
