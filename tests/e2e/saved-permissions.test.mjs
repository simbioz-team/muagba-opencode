import assert from "node:assert/strict"
import {execFileSync, spawn} from "node:child_process"
import {once} from "node:events"
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from "node:fs"
import {fileURLToPath} from "node:url"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {setTimeout as delay} from "node:timers/promises"
import {OpenCode} from "@opencode/client"
import {syncSavedPermissions} from "../../src/permissions/saved.ts"

test("OpenCode saved permissions follow the project, respect deny and can be revoked", {timeout: 45_000}, async t => {
  const tmp = mkdtempSync(join(tmpdir(), "muagba-permissions-"))
  const home = join(tmp, "home")
  const main = join(tmp, "main")
  const linked = join(tmp, "linked")
  const other = join(tmp, "other")
  const environment = home => ({
    PATH: process.env.PATH, HOME: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_MODELS_DEV: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "fixture-password",
  })
  let server
  let endpoint
  let terminal
  let client
  async function stop() {
    if (terminal?.pid && terminal.exitCode === null && terminal.signalCode === null) {
      const exited = once(terminal, "exit")
      terminal.kill()
      await exited
    }
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit")
      server.kill("SIGKILL")
      await exited
    }
  }
  t.after(async () => {
    await stop()
    rmSync(tmp, {recursive: true, force: true})
  })
  mkdirSync(home)
  const git = (cwd, ...args) => execFileSync("git", args, {cwd, env: environment(home), encoding: "utf8"})
  for (const tree of [main, other]) {
    mkdirSync(tree)
    git(tree, "init", "-q")
    git(tree, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-qm", tree)
  }
  git(main, "worktree", "add", "-q", "--detach", linked)

  async function start(userHome = home) {
    server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: main, env: environment(userHome), stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    server.stdout.on("data", chunk => { output += chunk })
    server.stderr.on("data", chunk => { output += chunk })
    await once(server, "spawn")
    const until = Date.now() + 10_000
    while (Date.now() < until && server.exitCode === null) {
      const baseUrl = /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0]
      if (baseUrl) {
        endpoint = baseUrl
        client = OpenCode.make({baseUrl, headers: {
          "x-opencode-directory": main,
          authorization: `Basic ${Buffer.from("opencode:fixture-password").toString("base64")}`,
        }})
        return
      }
      await delay(50)
    }
    throw new Error("OpenCode did not start")
  }

  const action = "shell"
  const resource = "git status"
  const session = (directory, effect = "ask") => client.session.create({
    location: {directory}, permissions: [{action, resource: "*", effect}],
  })
  async function check({id: sessionID}, expected, decision, command = resource) {
    const {id, effect} = await client.permission.create({
      sessionID, action, resources: [command], save: [command],
    })
    assert.equal(effect, expected, `${command}: expected ${expected}`)
    if (decision) {
      assert.deepEqual((await client.permission.list({sessionID})).map(r => r.id), [id])
      await client.permission.reply({sessionID, requestID: id, decision})
    }
    assert.deepEqual(await client.permission.list({sessionID}), [])
  }

  await start()
  const first = await session(main)
  const second = await session(linked)
  const {projectID} = first
  const file = join(home, "state", "muagba", projectID, "permissions.local.json")
  async function waitForRules(count) {
    const until = Date.now() + 8000
    while (Date.now() < until) {
      if (existsSync(file)) {
        const data = JSON.parse(readFileSync(file, "utf8"))
        if (!data.stale && data.rules.length === count) return data.rules
      }
      await delay(50)
    }
    assert.fail(`TUI did not publish ${count} rules`)
  }
  terminal = spawn("script", ["-qec", 'exec opencode --server "$URL" --session "$SID"', "/dev/null"], {
    cwd: main, stdio: ["pipe", "ignore", "ignore"],
    env: {...environment(home), TERM: "xterm-256color", URL: endpoint, SID: first.id,
      OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({plugins: [fileURLToPath(new URL("../../", import.meta.url))]})},
  })
  await once(terminal, "spawn")
  await waitForRules(0)
  assert.equal(second.projectID, projectID)
  const saved = () => client.permission.saved.list({projectID})
  async function snapshot(expected, project = projectID) {
    const state = join(home, "state")
    await syncSavedPermissions(client, project, state)
    const file = join(state, "muagba", project, "permissions.local.json")
    const data = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(data.projectID, project)
    assert.equal(data.stale, false)
    assert.deepEqual(data.rules.map(rule => rule.id), expected.map(rule => rule.id))
  }
  await Promise.all([check(first, "ask", "once"), check(second, "ask", "reject")])
  await snapshot([])
  await check(first, "ask", "reject")
  await check(second, "ask", "once")
  assert.deepEqual(await saved(), [])
  await check(first, "ask", "always")
  const rules = await saved()
  assert.equal(rules.length, 1)
  assert.equal(rules[0].resource, resource)
  assert.equal(rules[0].action, action)
  assert.equal((await waitForRules(1))[0].id, rules[0].id)
  await snapshot(rules)
  await check(first, "allow")
  await check(second, "allow")
  await check(await session(main, "deny"), "deny")
  await check(second, "ask", "reject", "git diff")
  const unrelated = await session(other)
  assert.notEqual(unrelated.projectID, projectID)
  await check(unrelated, "ask", "reject")
  await snapshot([], unrelated.projectID)
  for (const tree of [main, linked, other]) assert.equal(git(tree, "status", "--porcelain"), "")
  await stop()
  const anotherHome = join(tmp, "another-home")
  mkdirSync(anotherHome)
  await start(anotherHome)
  const anotherUser = await session(main)
  assert.equal(anotherUser.projectID, projectID)
  assert.deepEqual(await saved(), [])
  await check(anotherUser, "ask", "reject")
  await stop()
  await start()
  await snapshot(rules)
  await check(await session(linked), "allow")
  await client.permission.saved.remove({id: rules[0].id})
  await check(second, "ask", "reject")
  await snapshot([])
  assert.deepEqual(await saved(), [])
  await check(first, "ask", "reject")
})
