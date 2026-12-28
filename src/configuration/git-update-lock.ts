import { execFileSync, spawnSync } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs"
import { join } from "node:path"
import marker from "./update-marker.json" with { type: "json" }

// Use the same Git directory locks as checks.update and the check runner.
export function withGitUpdateLock<T>(root: string, operation: () => T, recoverUnified = false): T {
  const run = () => {
    if (!recoverUnified && lstatSync(join(root,marker.path),{throwIfNoEntry:false}))
      throw new Error(marker.message)
    return operation()
  }
  let git: string
  try {
    git = execFileSync(
      "git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
  } catch (error) {
    if (!lstatSync(join(root,".git"),{throwIfNoEntry:false}) && (error as {status?:number}).status === 128)
      return run()
    throw error
  }
  const [top, tree, project] = git.trimEnd().split("\n").map(path=>realpathSync(path))
  if (top !== realpathSync(root)) throw new Error("Укажите корень рабочего дерева Git")
  const locks: number[] = []
  try {
    for (const dir of new Set([project,tree])) {
      const fd = openSync(dir,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      locks.push(fd)
      const info = fstatSync(fd)
      if (info.uid !== process.getuid?.() || info.mode & 0o002) throw new Error(`${dir}: небезопасный каталог Git`)
      const result = spawnSync("flock",["--exclusive","--nonblock","3"],{stdio:["ignore","ignore","ignore",fd]})
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`${dir}: уже выполняется проверка или обновление профиля`)
    }
    if (lstatSync(join(tree,"muagba-checks-pending.json"),{throwIfNoEntry:false}))
      throw new Error("Незавершённое обновление профиля проверок; сначала выполните checks.update recover")
    return run()
  } finally {
    for (const fd of locks.reverse()) closeSync(fd)
  }
}
