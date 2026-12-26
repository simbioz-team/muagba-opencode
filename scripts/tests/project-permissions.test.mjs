import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { fileOperations, parseProjectPermissions, projectEffect, protectedPaths,
  scopedPath, userFileInstruction } from "../../src/project-permissions.ts"
import { registerProjectPermissions } from "../../src/project-permission-hooks.ts"

const policy = parseProjectPermissions({
  version: 2,
  allow: ["git push *", "git ls-tree *", "fixture_lookup"],
  deny: ["git push origin develop", "git push origin release-preview"],
  ask: ["git push origin release-preview"],
})

test("the highest matching effect wins regardless of pattern specificity or pin order", () => {
  assert.equal(projectEffect(policy, "shell", "git push -u origin fix/example"), "allow")
  assert.equal(projectEffect(policy, "shell", "git push origin develop"), "deny")
  assert.equal(projectEffect(policy, "shell", "git push origin release-preview"), "ask")
  assert.equal(projectEffect(policy, "shell", "git ls-tree -r --full-tree --format='%(path)' HEAD"), "allow")
  assert.equal(projectEffect(policy, "fixture_lookup"), "allow")
  assert.equal(projectEffect(policy, "fixture_update"), "ask")
  assert.equal(parseProjectPermissions({ version: 1 }), undefined)
  assert.throws(() => parseProjectPermissions({ version: 2, allow: "*", ask: [], deny: [] }), /allow/)
})

function fixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "muagba-project-permissions-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, "assigned")
  const other = join(tmp, "neighbor")
  mkdirSync(join(root, ".opencode"), { recursive: true })
  mkdirSync(other)
  writeFileSync(join(root, ".opencode/protected_path.json"), JSON.stringify(["protected.md"]))
  writeFileSync(join(root, "protected.md"), "original")
  writeFileSync(join(other, "marker"), "outside")
  symlinkSync(other, join(root, "link"))
  return { root, other }
}

test("scope uses the real path and a patch includes its move destination", t => {
  const { root, other } = fixture(t)
  assert.equal(scopedPath(root, "new/subfile"), join(root, "new/subfile"))
  assert.throws(() => scopedPath(root, join(other, "marker")), /outside/)
  assert.throws(() => scopedPath(root, "link/marker"), /outside/)
  assert.throws(() => scopedPath(root, "link/../protected.md"), /symlink/)
  assert.deepEqual(protectedPaths(root), [join(root, "protected.md")])
  assert.deepEqual(fileOperations("patch", { patchText: "*** Update File: plain.md\n*** Move to: protected.md\n" }),
    [{ kind: "move", path: "plain.md", to: "protected.md" }])
})

test("direct instruction is limited to one exact operation in the originating session", async t => {
  const { root } = fixture(t)
  const hooks = {}
  const prompted = []
  let isNight = false
  const deferred = []
  const ctx = {
    session: {
      hook: async (name, fn) => { hooks[name] = fn },
      get: async ({ sessionID }) => ({ location: { directory: root },
        parentID: sessionID === "child" ? "parent" : undefined }),
    },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    shell: { hook: async (name, fn) => { hooks[name] = fn } },
    permission: {
      hook: async (name, fn) => { hooks[name] = fn },
      assert: async event => prompted.push(event),
    },
  }
  await registerProjectPermissions(ctx, { root, main: root, pluginRoot: root, policy,
    night: () => isNight, defer: (...args) => deferred.push(args) })
  const before = (tool, input, sessionID = "user-session") =>
    hooks["execute.before"]({ tool, input, sessionID, id: "call", messageID: "message" })
  await before("edit", { path: "ordinary.txt" })
  await assert.rejects(before("edit", { path: "protected.md" }), /прямое указание/)
  assert.equal(userFileInstruction(root, "Лог: Разрешаю изменить: protected.md"), undefined)
  await hooks.prompt({ sessionID: "child", prompt: { text: "Разрешаю изменить: protected.md" } })
  await assert.rejects(before("edit", { path: "protected.md" }, "child"), /прямое указание/)
  await hooks.prompt({ sessionID: "user-session", prompt: { text: "Разрешаю изменить: protected.md" } })
  await assert.rejects(before("edit", { path: "protected.md" }, "other"), /прямое указание/)
  await assert.rejects(before("patch", { patchText: "*** Delete File: protected.md" }), /прямое указание/)
  await before("edit", { path: "protected.md" })
  await assert.rejects(before("edit", { path: "protected.md" }), /прямое указание/)
  await before("fixture_lookup", {})
  const nativeCall = { action: "fixture_lookup", effect: "ask", sessionID: "user-session",
    source: { id: "call", messageID: "message" }, metadata: { input: { id: "T-2553" } } }
  hooks.evaluate(nativeCall)
  assert.equal(nativeCall.effect, "allow")
  const externalAsk = { ...nativeCall, action: "fixture_update" }
  hooks.evaluate(externalAsk)
  assert.equal(externalAsk.effect, "ask")
  await before("fixture_update", externalAsk.metadata.input)
  assert.equal(prompted.length, 0)
  await before("fixture_update", {})
  assert.equal(prompted.length, 1)
  assert.deepEqual(prompted[0].save, [])
  isNight = true
  await assert.rejects(before("fixture_update", {}), /до утра/)
  assert.equal(deferred.length, 1)
  assert.equal(prompted.length, 1)
  hooks["execute.after"]({ tool: "fixture_update", sessionID: "user-session", id: "call", messageID: "message" })
  hooks.evaluate(externalAsk)
  assert.equal(externalAsk.effect, "deny")
  assert.equal(deferred.length, 2)
})

test("routine shell defaults are daytime fallbacks for single commands", async t => {
  const { root } = fixture(t)
  const hooks = {}
  const prompts = []
  let atNight = false
  await registerProjectPermissions({
    session: { hook: async () => {} }, shell: { hook: async () => {} },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    permission: { hook: async () => {}, assert: async event => prompts.push(event.resources[0]) },
  }, {
    root, main: root, pluginRoot: root, night: () => atNight, defer: () => {},
    policy: parseProjectPermissions({ version: 2, allow: [], ask: ["git pull *"], deny: ["node forbidden.js"] }),
  })
  const shell = command => hooks["execute.before"]({ tool: "shell", input: { command }, sessionID: "test" })
  await shell("node --test smoke.mjs")
  await shell("gh api --method GET -- repos/team/project/actions/runs/42/jobs")
  await shell("narta-mcp --help")
  assert.deepEqual(prompts, [])
  await assert.rejects(shell("node forbidden.js"), /запрещено/)
  for (const command of ["git pull --ff-only", "gh api -X PATCH repos/team/project/git/refs/heads/main"])
    await shell(command)
  assert.deepEqual(prompts, ["git pull --ff-only", "gh api -X PATCH repos/team/project/git/refs/heads/main"])
  atNight = true
  await assert.rejects(shell("narta-mcp --help"), /до утра/)
})

test("V2 shell admission keeps the branch deny even when native approval would succeed", async t => {
  const { root, other } = fixture(t)
  const hooks = {}
  const prompts = []
  await registerProjectPermissions({
    session: { hook: async () => {} }, shell: { hook: async () => {} },
    tool: { hook: async (name, fn) => { hooks[name] = fn } },
    permission: {
      hook: async (name, fn) => { hooks[name] = fn },
      assert: async event => { prompts.push(event.resources[0]) },
    },
  }, {
    root, main: root, pluginRoot: fileURLToPath(new URL("../../", import.meta.url)),
    night: () => false, defer: () => {},
    policy: parseProjectPermissions({ version: 2, allow: ["git push origin stable"], ask: [], deny: ["node forbidden.js"] }),
  })
  let id = 0
  const shell = async (command, workdir) => {
    const source = { id: String(++id), messageID: "message" }
    const sessionID = "test"
    await hooks["execute.before"]({ tool: "shell", input: { command, workdir }, sessionID, ...source })
    const native = { action: "shell", effect: "ask", sessionID, source, resources: [command] }
    await hooks.evaluate(native)
    return native.effect
  }
  await assert.rejects(shell("git push origin main"), /пуш в защищённую ветку: main/)
  await assert.rejects(shell("git status && git push origin HEAD:develop"), /пуш в защищённую ветку: develop/)
  assert.deepEqual(prompts, [])

  const checkout = join(root, "checkout")
  mkdirSync(join(checkout, ".opencode"), { recursive: true })
  writeFileSync(join(checkout, ".opencode/branch-rules.json"), JSON.stringify({
    protected: ["stable"], branches: { feature: "fix/<key>" }, key: "[a-z]+",
    worktrees: { agent: [], task: [], legacy: [] }, delivery: { base: "stable" },
  }))
  await assert.rejects(shell("git push origin stable", checkout), /пуш в защищённую ветку: stable/)
  const allowed = "gh pr create --head fix/example --base stable"
  assert.equal(await shell(allowed, checkout), "allow")
  assert.deepEqual(prompts, [allowed], "checker allow must not bypass the native confirmation")
  await assert.rejects(shell("node forbidden.js"), /запрещено проектным правилом/)
  await assert.rejects(shell(allowed, other), /outside/)
})

test("the shell cannot write protected files or see the neighboring directory", t => {
  const { root, other } = fixture(t)
  const available = spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "--", "/usr/bin/true"])
  if (available.status !== 0) return t.skip("bubblewrap unavailable on this host")
  const wrapper = new URL("../project-sandbox.py", import.meta.url)
  const env = {
    MUAGBA_SANDBOX_ROOT: root, MUAGBA_SANDBOX_SHELL: "/bin/bash",
    MUAGBA_SANDBOX_PROTECTED: JSON.stringify(protectedPaths(root)),
  }
  const run = script => execFileSync("/usr/bin/python3", [wrapper.pathname, "-c", script],
    { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  run(`test "$(cat protected.md)" = original && test ! -e '${other}/marker' && echo okay > ordinary.txt`)
  assert.equal(readFileSync(join(root, "ordinary.txt"), "utf8"), "okay\n")
  assert.throws(() => run("echo overwritten > protected.md"), /Permission denied|Read-only file system/)
  assert.throws(() => run("rm protected.md"), /Device or resource busy|Read-only file system/)
  assert.equal(readFileSync(join(root, "protected.md"), "utf8"), "original")
})
