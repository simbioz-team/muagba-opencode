import assert from "node:assert/strict"
import {execFileSync, spawn} from "node:child_process"
import {once} from "node:events"
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from "node:fs"
import {createServer} from "node:http"
import {tmpdir} from "node:os"
import {dirname, join} from "node:path"
import {test} from "node:test"
import {setTimeout as delay} from "node:timers/promises"
import {fileURLToPath} from "node:url"
import {OpenCode} from "@opencode/client"

const repo = fileURLToPath(new URL("../../", import.meta.url))
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], {encoding: "utf8"}).trim()
function put(file, content) {
  mkdirSync(dirname(file), {recursive: true})
  writeFileSync(file, content)
}

async function eventually(fn, label, timeout = 8_000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const result = fn()
    if (result) return result
    await delay(50)
  }
  throw new Error(label)
}

async function checkUsage(main, unpacked, sessionID, messages, compaction) {
  const db = join(main, ".muagba/runtime/usage/usage.sqlite3")
  await eventually(() => existsSync(db), "No usage ledger in the main checkout")
  const {calls, total} = await eventually(() => {
    const report = JSON.parse(execFileSync("python3", ["-I", join(unpacked, "src/usage/ledger.py"), db], {
      input: JSON.stringify({action: "report", format: "detail", filter: {sessionID}}), encoding: "utf8",
    }))
    return report.calls.length >= messages.length && report
  }, `Usage ledger did not record all ${messages.length} model requests`)
  assert.equal(calls.length, messages.length)
  const summaries = calls.filter(call => call.source === "compaction")
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].input, compaction.tokens.input)
  assert.equal(summaries[0].output, compaction.tokens.output)
  assert.ok(calls.some(call => call.source === "assistant"))
  // Distinct input counts expose a duplicate even if another request was dropped.
  calls.sort((a, b) => a.input - b.input)
  let input = 0, output = 0
  for (const [index, call] of calls.entries()) {
    const {prompt_tokens, completion_tokens} = messages[index].usage
    input += prompt_tokens
    output += completion_tokens
    assert.equal(call.sessionID, sessionID)
    assert.equal(call.role, "build")
    assert.equal(call.contextWindow, 64000)
    assert.deepEqual([call.input, call.output], [prompt_tokens, completion_tokens])
    assert.equal(call.subscription, "Test")
    assert.equal(call.cost, 0)
    assert.ok(Math.abs(call.estimatedUSD - (prompt_tokens + 2 * completion_tokens) / 1e6) < 1e-12)
  }
  assert.equal(total.calls, messages.length)
  assert.equal(total.compactions, 1)
  assert.equal(total.tokens, input + output)
  assert.equal(total.recordedUSD, 0)
  const expectedUSD = (input + 2 * output) / 1e6
  assert.ok(Math.abs(total.estimatedUSD - expectedUSD) < 1e-12)
  assert.ok(Math.abs(total.totalUSD - expectedUSD) < 1e-12)
}

// Separate from the normal unit gate: requires the OpenCode executable.
test("packed OpenCode plugin archives actual compaction and logs the session's worktree", {timeout: 45_000}, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "muagba-live-"))
  let server
  const mock = createServer()
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit")
      server.kill("SIGKILL")
      await exited
    }
    mock.closeAllConnections()
    mock.close()
    rmSync(tmp, {recursive: true, force: true})
  })
  const [{filename}] = JSON.parse(execFileSync("npm", [
    "pack", "--json", "--ignore-scripts", "--pack-destination", tmp,
  ], {cwd: repo, env: {...process.env, npm_config_cache: join(tmp, "npm-cache")}, encoding: "utf8"}))
  execFileSync("tar", ["-xzf", join(tmp, filename), "-C", tmp])
  const unpacked = join(tmp, "package")
  const ignored = readFileSync(join(unpacked, "template/.gitignore"))
  assert.deepEqual(ignored, readFileSync(join(repo, "template/.gitignore")))
  symlinkSync(join(repo, "node_modules"), join(unpacked, "node_modules"), "dir")

  const messages = []
  const compactions = []
  let modelText = "fixture-turn"
  const summaryMarker = "real fixture compaction summary"
  mock.on("request", async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return }
    const prompt_tokens = 32 + messages.length
    const usage = {prompt_tokens, completion_tokens: 8, total_tokens: prompt_tokens + 8}
    messages.push({request: JSON.parse(body), usage})
    res.writeHead(200, {"content-type": "text/event-stream"})
    const base = {id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: "test"}
    const probe = messages.at(-1).request.tools?.some(tool => tool.function.name === "shell") &&
      !messages.slice(0,-1).some(m => m.request.tools?.some(tool => tool.function.name === "shell"))
    const call = {index:0, id:"call_2614", type:"function", function:{name:"shell",
      arguments:JSON.stringify({command:"git status secret-fixture-2614", description:"permission fixture"})}}
    for (const data of [
      {choices: [{index: 0, delta: probe ? {role:"assistant", tool_calls:[call]} :
        {role: "assistant", content: modelText}, finish_reason: null}]},
      {choices: [{index: 0, delta: {}, finish_reason: probe ? "tool_calls" : "stop"}]},
      {choices: [], usage},
    ]) res.write(`data: ${JSON.stringify({...base, ...data})}\n\n`)
    res.end("data: [DONE]\n\n")
  })
  mock.listen(0, "127.0.0.1")
  await once(mock, "listening")

  const main = join(tmp, "main")
  const linked = join(tmp, "linked")
  mkdirSync(main)
  git(main, "init", "-q")
  put(join(main, ".gitignore"), Buffer.concat([ignored, Buffer.from("\n/.opencode/\n/.claude/\n/opencode.jsonc\n")]))
  put(join(main, ".muagba/manifest.json"), JSON.stringify({
    muagbaVersion:"0.8.0",schemaVersions:{},managedFiles:{},
  }))
  put(join(main, ".muagba/permissions/base.yaml"), `version: 1
allow:
  - shell: "git *"
deny:
  - shell: "git status *"
`)
  const config = JSON.stringify({
    plugins: [unpacked],
    model: "fixture/test", smallModel: "fixture/test",
    providers: {fixture: {
      name: "Local fixture",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {apiKey: "fixture", baseURL: `http://127.0.0.1:${mock.address().port}/v1`},
      models: {test: {name: "Fixture", limit: {context: 64000, output: 4096},
        cost: {input: 0, output: 0, cache_read: 0, cache_write: 0}}},
    }},
  })
  git(main, "add", ".")
  git(main, "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "fixture")
  git(main, "worktree", "add", "--detach", linked)
  put(join(main, ".muagba/local/usage.yaml"), JSON.stringify({
    plans: {"fixture/test": {subscription: "Test", cost: [{input: 1, output: 2, cache: {read: 0.1, write: 1}}]}},
  }))
  for (const tree of [main, linked]) put(join(tree, "opencode.jsonc"), config)
  const old = join(main, ".opencode/logs/compact/old.md")
  const journal = join(main, ".muagba/runtime/logs/agents.jsonl")
  const archive = join(main, ".muagba/runtime/logs/compact")
  put(old, "old summary kept\n")
  const home = join(tmp, "home")
  mkdirSync(home)
  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: main,
    env: {
      PATH: process.env.PATH, HOME: home,
      XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
      XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
      OPENCODE_DISABLE_MODELS_DEV: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", FIXTURE_API_KEY: "fixture",
      OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "fixture-password",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  server.stdout.on("data", chunk => { output += chunk })
  server.stderr.on("data", chunk => { output += chunk })
  server.on("error", err => { output += err.message })
  try {
    const baseUrl = await eventually(() => /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0], "OpenCode did not start")
    const client = OpenCode.make({baseUrl, headers: {
      "x-opencode-directory": main,
      authorization: `Basic ${Buffer.from("opencode:fixture-password").toString("base64")}`,
    }})
    const req = {signal: AbortSignal.timeout(12_000)}
    await client.location.get({location: {directory: main}}, req)
    const {id: sessionID} = await client.session.create({
      permissions: [{action:"shell",resource:"git *",effect:"allow"}],
      model: {providerID: "fixture", id: "test"},
      location: {directory: linked},
    }, req)
    await client.session.prompt({sessionID, text: "One fixture turn"}, req)
    await client.experimental.session.wait({sessionID}, req)
    assert.ok(messages.some(m => m.request.messages.some(item => item.tool_call_id === "call_2614" &&
      String(item.content).includes("запрещено (.muagba/permissions/base.yaml)"))))
    assert.deepEqual(await client.permission.list({sessionID}, req), [])
    const auditDir = join(main, ".muagba/runtime/logs/permission-audit")
    const audit = await eventually(() => existsSync(auditDir) && readdirSync(auditDir)
      .map(name => readFileSync(join(auditDir, name), "utf8")).join(""),
      "Нет журнала разрешений", 1500)
    assert.ok(!audit.includes("secret-fixture-2614"))
    const records = audit.trim().split("\n").map(line => JSON.parse(line))
    const refusal = records.find(row => row.session === sessionID && row.decision === "deny")
    assert.equal(refusal?.operation, "git.status")
    assert.deepEqual(refusal.rules.map(r => r.group), ["allow", "deny"])
    const turns = () => existsSync(journal) ? readFileSync(journal, "utf8").trim().split("\n").map(line =>
      JSON.parse(line)).filter(row => row.event === "turn" && row.session_id === sessionID) : []
    await eventually(() => turns().length, "No turn in the common journal")
    assert.ok(turns().every(row => row.cwd === linked), "turn must record the session directory")

    modelText = [
      "## Objective", `- ${summaryMarker}`,
      "## Requirements", "- none",
      "## Decisions", "- none",
      "## Work State", "### Completed", "- fixture turn", "### Active", "- none", "### Blocked", "- none",
      "## Next Move", "1. none",
      "## Relevant Files", "- none",
      "## Important Context", "- none",
    ].join("\n")
    const controller = new AbortController()
    const events = client.event.subscribe({
      types: ["session.compaction.started", "session.compaction.ended", "session.compaction.failed"],
      signal: AbortSignal.any([controller.signal, req.signal]),
    })[Symbol.asyncIterator]()
    try {
      assert.equal((await events.next()).value?.type, "server.connected")
      const readEvents = (async () => {
        while (true) {
          const item = await events.next()
          if (item.done) return
          if (item.value.data?.sessionID !== sessionID) continue
          compactions.push(item.value)
          if (item.value.type !== "session.compaction.started") return
        }
      })()
      await client.session.compact({sessionID}, req)
      await client.experimental.session.wait({sessionID}, req)
      await readEvents
    } finally {
      controller.abort()
      await events.return?.()
    }
    assert.ok(compactions.some(event => event.type === "session.compaction.ended" && event.data.text.includes(summaryMarker)))
    const summary = await eventually(() => existsSync(archive) && readdirSync(archive).find(file =>
      readFileSync(join(archive, file), "utf8").includes(summaryMarker)), "Actual model summary missing from the common archive")
    assert.ok(messages.length >= 2)
    assert.equal(readFileSync(old, "utf8"), "old summary kept\n")
    assert.ok(!existsSync(join(linked, ".muagba/runtime/logs")))
    assert.deepEqual(readdirSync(archive), [summary])
    await checkUsage(main, unpacked, sessionID, messages,
      compactions.find(event => event.type === "session.compaction.ended").data)
    await client.session.command({sessionID,name:"muagba-base/permission-report",text:`session=${sessionID}`},req)
    const inbox = await client.session.inbox.list({sessionID},req)
    const entry = inbox.find(item => item.payload?.description === "Аудит разрешений MUAGBA")
    assert.ok(entry,"No permission summary in session")
    const report = JSON.parse(entry.payload.text)
    assert.equal(report.denials,1)
    assert.equal(report.costs.calls.length,1)
    assert.equal(report.costs.calls[0].call,refusal.call)
    assert.ok(!existsSync(join(linked, ".muagba/runtime/usage")))
    assert.equal(git(linked, "status", "--porcelain"), "", "only an unmodified fixture tree may be removed")
    git(main, "worktree", "remove", linked)
    assert.equal(existsSync(linked), false)
    assert.ok(readFileSync(join(archive, summary), "utf8").includes(summaryMarker))
  } catch (error) {
    t.diagnostic(output.slice(-3000).replace(/server password \S+/g, "server password [redacted]"))
    t.diagnostic(`model requests: ${messages.length}; archive files: ${existsSync(archive) ? readdirSync(archive).join(", ") : "none"}`)
    t.diagnostic(JSON.stringify(compactions))
    if (existsSync(journal)) t.diagnostic(readFileSync(journal, "utf8").slice(-2400))
    throw error
  }
})
