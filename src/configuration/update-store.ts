import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { withGitUpdateLock } from "./git-update-lock.ts"
import marker from "./update-marker.json" with { type: "json" }

export type Change = { path: string; before: string | null; after: string | null; targetMode?: number; expectedMode?: number }
type Entry = Change & { mode: number }
type Journal = { version: 1; project: string; id: string; entries: Entry[] }
type Store = { root: number; state: number; key: string; markerOwner: string }
const manifest = "@state"
const defaults = /^\.muagba\/(?:local\/permissions|(?:defaults\/)?permissions\/(?:base|day|night|(?:roles|mcp|plugins)\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*))\.yaml$/
export const isPermissionLayer=(path:string)=>defaults.test(path)
export const isLegacyMcpPolicy=(path:string)=>/^\.opencode\/mcp-permissions\/[\w-]+\/opencode\.jsonc$/.test(path)
const configuration = /^\.muagba\/(?:manifest\.json|\.gitignore|permissions\/base\.yaml|(?:defaults\/)?(?:config\.yaml|(?:orchestration|checks)\/[a-z][a-zA-Z0-9_-]*\.yaml))$/
type FrameEntry = { path: string }
type FrameManifest = { files: FrameEntry[]; retiredFiles?: FrameEntry[]; blocks: FrameEntry[] }
let framePaths: Set<string> | undefined
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants
const dirFlags = O_RDONLY | O_NOFOLLOW | O_DIRECTORY
const uid = process.getuid?.()
const proc = (fd: number) => `/proc/self/fd/${fd}`

function checkPath(path: string) {
  if (typeof path !== "string" || path.split("/").some(part=>!part || part==="." || part==="..") ||
      !([manifest,"opencode.jsonc",".opencode/check.sh",".opencode/permissions.json"].includes(path) ||
      isPermissionLayer(path) || isLegacyMcpPolicy(path) || configuration.test(path) || isFramePath(path)))
    throw new Error("Недопустимый путь обновления MUAGBA")
}

function isFramePath(path: string) {
  if (!framePaths) {
    framePaths = new Set([".opencode/muagba-sync.json"])
    let text: string
    try { text = fs.readFileSync(new URL("../../sync/manifest.json",import.meta.url),"utf8") }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return framePaths.has(path)
      throw error
    }
    const registry = JSON.parse(text) as FrameManifest
    for (const entry of [...registry.files,...registry.retiredFiles ?? [],...registry.blocks])
      framePaths.add(entry.path)
  }
  return framePaths.has(path)
}

function validMode(mode:number|undefined) {
  return mode === undefined || Number.isInteger(mode) && mode >= 0 && mode <= 0o777 && !(mode & 0o002)
}

function validate(changes: Change[]) {
  const seen = new Set<string>()
  for (const { path, before, after, targetMode, expectedMode } of changes) {
    checkPath(path)
    if (seen.has(path) || ![before, after].every(v => v === null || typeof v === "string" && Buffer.from(v).toString() === v) ||
        !validMode(targetMode) || !validMode(expectedMode) ||
        (targetMode !== undefined && (after === null || path === manifest)))
      throw new Error(`Некорректное изменение: ${path}`)
    seen.add(path)
  }
}

// Linux openat equivalent: every lookup is relative to an already opened
// directory. Never follow a project-controlled symlink, including on mkdir.
function directory(start: string, parts: string[], create: boolean, state = false) {
  let fd = fs.openSync(start, start === "/" ? dirFlags : O_RDONLY | O_DIRECTORY)
  let privateParent = false
  try {
    for (const part of parts) {
      const path = join(proc(fd), part)
      if (create && !fs.lstatSync(path, { throwIfNoEntry: false })) {
        try { fs.mkdirSync(path, 0o700) } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
        }
        fs.fsyncSync(fd)
      }
      const next = fs.openSync(path, dirFlags)
      fs.closeSync(fd)
      fd = next
      const info = fs.fstatSync(fd)
      if (start !== "/" && (info.uid !== uid || info.mode & 0o002))
        throw new Error("Небезопасный каталог проекта")
      if (state && ((info.uid !== uid && info.uid !== 0) ||
          (!privateParent && (info.mode & 0o022) && !(info.mode & 0o1000))))
        throw new Error("Небезопасный каталог состояния пользователя")
      if (info.uid === uid && !(info.mode & 0o077)) privateParent = true
      if (state && fs.lstatSync(join(proc(fd), ".git"), { throwIfNoEntry: false }))
        throw new Error("Каталог состояния находится в репозитории")
    }
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function openRoot(root: string) {
  const fd = directory("/", resolve(root).split("/").filter(Boolean), false)
  const info = fs.fstatSync(fd)
  if (info.uid !== uid || info.mode & 0o002) {
    fs.closeSync(fd)
    throw new Error("Небезопасный корень проекта")
  }
  return fd
}

function openStore(root: number, path: string, create: boolean): Store | null {
  const base = process.env.XDG_STATE_HOME || join(homedir(), ".local/state")
  const statePath = resolve(base, "muagba", "permission-updates")
  if (!isAbsolute(base) || path === "/" || statePath === path || statePath.startsWith(`${path}/`))
    throw new Error("Журнал обновления должен находиться вне проекта")
  const info = fs.fstatSync(root, { bigint: true })
  const key = createHash("sha256").update(`${path}:${info.dev}:${info.ino}:${info.birthtimeNs}`).digest("hex")
  let state: number
  try { state = directory("/", statePath.split("/").filter(Boolean), create, true) } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
  const infoState = fs.fstatSync(state, {bigint:true})
  if (Number(infoState.uid) !== uid || (Number(infoState.mode) & 0o777) !== 0o700) {
    fs.closeSync(state)
    throw new Error("Журнал обновления не защищён")
  }
  const markerOwner = createHash("sha256").update(`${key}:${infoState.dev}:${infoState.ino}:${infoState.birthtimeNs}`).digest("hex")
  return { root, state, key, markerOwner }
}

function parent(store: Store, path: string, create: boolean) {
  if (path === manifest) return directory(proc(store.state), [], false)
  return directory(proc(store.root), path.split("/").slice(0, -1), create)
}

function filename(store: Store, path: string) {
  return path === manifest ? `${store.key}.state.json` : basename(path)
}

function snapshot(file: string, privateFile = false) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) return { text: null, mode: 0o600 }
  if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || info.mode & 0o7002 ||
      (privateFile && (info.mode & 0o777) !== 0o600))
    throw new Error(`Небезопасный файл: ${basename(file)}`)
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const current = fs.fstatSync(fd)
    if (info.dev !== current.dev || info.ino !== current.ino || info.ctimeMs !== current.ctimeMs)
      throw new Error(`Подмена файла: ${basename(file)}`)
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(fd))
    return { text, mode: current.mode & 0o777 }
  } finally { fs.closeSync(fd) }
}

function snapshotProject(root: number, path: string) {
  let fd: number
  try { fd = directory(proc(root), path.split("/").slice(0, -1), false) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: null, mode: 0o600 }
    throw error
  }
  try { return snapshot(join(proc(fd), basename(path))) }
  finally { fs.closeSync(fd) }
}

function inspect(store: Store, path: string) {
  return path === manifest ? snapshot(join(proc(store.state), filename(store, path)), true) : snapshotProject(store.root, path)
}

// A local owner grant is read-only. Never add it to the update allowlist.
export const coordinatorGrant = ".muagba/local/coordinators.yaml"
export function readCoordinatorGrant(root: string) {
  const fd = openRoot(root)
  try { return snapshotProject(fd, coordinatorGrant) }
  finally { fs.closeSync(fd) }
}

export function readSafe(root: string, path: string): string | null {
  return readSafeImage(root,path).text
}

export function readSafeImage(root: string, path: string) {
  checkPath(path)
  const fd = openRoot(root)
  try {
    if (path !== manifest) return snapshotProject(fd, path)
    const store = openStore(fd, resolve(root), false)
    if (!store) return { text:null, mode:0o600 }
    try { return inspect(store, path) }
    finally { fs.closeSync(store.state) }
  }
  finally { fs.closeSync(fd) }
}

function writeDraft(file: string, text: string, mode: number) {
  const fd = fs.openSync(file, "wx", 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fchmodSync(fd, mode)
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

function conflict(path: string): never {
  throw new Error(`Файл изменён после проверки: ${path}`)
}

function apply(root: Store, entry: Entry, id: string, undo: boolean) {
  const { path, mode } = entry
  const afterMode = entry.targetMode ?? mode
  const expected = undo ? entry.after : entry.before
  const target = undo ? entry.before : entry.after
  const dir = parent(root, path, target !== null)
  const file = join(proc(dir), filename(root, path))
  const draft = `${file}.${id}.tmp`
  try {
    if (undo) fs.rmSync(draft, { force: true })
    if (target !== null) writeDraft(draft, target, undo ? mode : afterMode)
    const current = snapshot(file, path === manifest)
    if (current.text !== expected || (expected !== null && current.mode !== (undo ? afterMode : mode))) conflict(path)
    if (target === null) fs.unlinkSync(file)
    else fs.renameSync(draft, file)
    fs.fsyncSync(dir)
  } finally { fs.closeSync(dir) }
}

function removeJournal(state: number, file: string) {
  fs.unlinkSync(file)
  fs.fsyncSync(state)
}

function restore(root: Store, file: string) {
  const { text } = snapshot(file, true)
  if (text === null) return
  let journal: Journal
  try { journal = JSON.parse(text) } catch { throw new Error("Повреждён журнал обновления") }
  if (journal?.version !== 1 || journal.project !== root.key || !Array.isArray(journal.entries) ||
      typeof journal.id !== "string" || !/^[0-9a-f-]{36}$/.test(journal.id))
    throw new Error("Недостоверный журнал обновления")
  validate(journal.entries)
  // Check the whole set before undoing anything. A second interruption is safe:
  // entries already restored match their before image.
  const pending = journal.entries.filter(({ path, before, after, mode, targetMode }) => {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777 || mode & 0o002 || (path === manifest && mode !== 0o600))
      throw new Error("Недостоверные права в журнале")
    const current = inspect(root, path)
    if (current.text === before && (before === null || current.mode === mode)) return false
    if (current.text !== after || (after !== null && current.mode !== (targetMode ?? mode))) conflict(path)
    return true
  })
  for (const entry of pending.reverse()) apply(root, entry, journal.id, true)
  for (const { path, before, mode } of journal.entries) {
    const restored = inspect(root, path)
    if (restored.text !== before || (before !== null && restored.mode !== mode)) conflict(path)
    let dir: number
    try { dir = parent(root, path, false) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    try { fs.rmSync(join(proc(dir), `${filename(root, path)}.${journal.id}.tmp`), { force: true }) }
    finally { fs.closeSync(dir) }
  }
  removeJournal(root.state, file)
}

function pendingMarker(store: Store, create: boolean) {
  const {markerOwner} = store
  let fd: number
  try { fd = parent(store,marker.path,create) }
  catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  const file = join(proc(fd),basename(marker.path))
  try {
    const text = snapshot(file,true).text
    if (text !== null && text !== markerOwner) throw new Error(marker.message)
    return {
      present:text !== null,
      publish() {
        const draft = `${file}.tmp`
        fs.rmSync(draft,{force:true})
        writeDraft(draft,markerOwner,0o600)
        fs.renameSync(draft,file)
        fs.fsyncSync(fd)
      },
      finish() { removeJournal(fd,file) },
      close() { fs.closeSync(fd) },
    }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function transaction(root: Store, changes: Change[], checkLock = false) {
  const pending = checkLock ? pendingMarker(root,false) : undefined
  try {
    if (pending?.present && changes.length) throw new Error(marker.message)
    applyTransaction(root,changes)
    if (pending?.present) pending.finish()
  } finally { pending?.close() }
}

function applyTransaction(root: Store, changes: Change[]) {
  const { state, key } = root
  const file = join(proc(state), `${key}.json`)
  const draft = `${file}.tmp`
  fs.rmSync(draft, { force: true })
  restore(root, file)
  validate(changes)
  const entries = changes.map(change => {
    const { text, mode } = inspect(root, change.path)
    if (text !== change.before || (change.expectedMode !== undefined && change.expectedMode !== mode)) conflict(change.path)
    return { ...change, mode }
  }).filter(c => changeWrites(c))
  if (!entries.length) return
  const journal: Journal = { version: 1, project: key, id: randomUUID(), entries }
  const pending = entries.some(entry=>needsCheckLock(entry.path)) ? pendingMarker(root,true) : undefined
  try {
    pending?.publish()
    writeDraft(draft, JSON.stringify(journal), 0o600)
    fs.renameSync(draft, file)
    fs.fsyncSync(state)
  } catch (error) {
    pending?.close()
    throw error
  }
  try {
    for (const entry of entries) apply(root, entry, journal.id, false)
    for (const { path, after, mode, targetMode } of entries) {
      const current = inspect(root, path)
      if (current.text !== after || (after !== null && current.mode !== (targetMode ?? mode))) conflict(path)
    }
    for (const change of changes.filter(c=>!changeWrites(c))) {
      const current = inspect(root, change.path)
      if (current.text !== change.after || (change.expectedMode !== undefined && current.mode !== change.expectedMode)) conflict(change.path)
    }
  } catch (error) {
    try {
      restore(root,file)
      pending?.finish()
    } finally { pending?.close() }
    throw error
  }
  // If interrupted here, recovery sees a committed transaction once the
  // private journal is gone. Readers remain fenced until marker removal.
  try {
    removeJournal(state,file)
    pending?.finish()
  } finally { pending?.close() }
}

export function changeWrites(change: Change) {
  return change.before !== change.after ||
    (change.targetMode !== undefined && change.targetMode !== change.expectedMode)
}

function needsCheckLock(path: string) {
  return [".muagba/manifest.json",".muagba/config.yaml",".muagba/defaults/config.yaml",
    ".opencode/check.sh",".opencode/plugin-root"].includes(path) ||
    /^\.muagba\/(?:defaults\/)?checks\//.test(path)
}

export function commitChanges(root: string, changes: Change[]): void {
  const path = resolve(root)
  const fd = openRoot(path)
  try {
    // flock is retained by our open directory description until close, even
    // across different XDG homes. Isolate Python from project imports.
    const lock = spawnSync("/usr/bin/python3", ["-IS", "-c", "import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)"],
      { stdio: ["ignore", "ignore", "ignore", fd], timeout: 5000 })
    if (lock.error) throw lock.error
    if (lock.status !== 0) throw new Error("Не удалось заблокировать проект для обновления MUAGBA")
    if (changes.some(change=>isFramePath(change.path))) {
      const script = fileURLToPath(new URL("../../scripts/template_sync.py",import.meta.url))
      const window = spawnSync("/usr/bin/python3",["-I",script,"--window-closed",path],{timeout:5000})
      if (window.error) throw window.error
      if (window.status !== 0) throw new Error("Закройте окно правки каркаса и повторите обновление")
    }
    const store = openStore(fd, path, true)!
    try {
      const recovery = fs.lstatSync(join(proc(store.state),`${store.key}.json`),{throwIfNoEntry:false})
      if (recovery || changes.some(change=>needsCheckLock(change.path)) ||
          fs.lstatSync(join(path,marker.path),{throwIfNoEntry:false}))
        withGitUpdateLock(path,()=>transaction(store,changes,true),true)
      else transaction(store,changes)
    }
    finally { fs.closeSync(store.state) }
  } finally { fs.closeSync(fd) }
}

export function recoverChanges(root: string): void {
  // An ordinary launch without a pending transaction needs neither a
  // writable state directory nor a lock. A commit rechecks under the lock.
  const path = resolve(root)
  const fd = openRoot(path)
  try {
    const store = openStore(fd,path,false)
    if (!store) {
      if (fs.lstatSync(join(path,marker.path),{throwIfNoEntry:false})) throw new Error(marker.message)
      return
    }
    try {
      if (!fs.lstatSync(join(proc(store.state),`${store.key}.json`),{throwIfNoEntry:false}) &&
          !fs.lstatSync(join(path,marker.path),{throwIfNoEntry:false})) return
    } finally { fs.closeSync(store.state) }
  } finally { fs.closeSync(fd) }
  commitChanges(root, [])
}
