import assert from "node:assert/strict"
import {execFileSync, spawn} from "node:child_process"
import {once} from "node:events"
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {createServer} from "node:http"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {test} from "node:test"
import {setTimeout as delay} from "node:timers/promises"
import {fileURLToPath} from "node:url"
import {OpenCode} from "@opencode/client"

async function eventually(check, message) {
  const deadline = Date.now() + 8_000
  do {
    const result = await check()
    if (result) return result
    await delay(50)
  } while (Date.now() < deadline)
  assert.fail(message)
}

test("project ask overrides session allow; always answers subsequent shell calls without another question", {timeout: 45_000}, async t => {
  const tmp = mkdtempSync(join(tmpdir(), "muagba-questions-"))
  const home = join(tmp, "home")
  const directory = join(tmp, "project")
  const audit = join(directory, ".muagba/runtime/logs/permission-audit")
  const records = () => existsSync(audit) ? readdirSync(audit).filter(name => name.endsWith(".jsonl"))
    .flatMap(name => readFileSync(join(audit, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))) : []
  const command = "git status --short -- fixture.txt"
  // rmdir cannot remove a regular file even if the guard regresses.
  const guarded = "rmdir probe.data"
  const results = new Map()
  let nextCall
  let server
  const mock = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end()
    let body = ""
    for await (const chunk of req) body += chunk
    const {messages, tools} = JSON.parse(body)
    for (const item of messages) {
      if (item.role === "tool") results.set(item.tool_call_id, item.content)
    }
    // Title generation and follow-up completions must not trigger extra calls.
    const id = tools?.some(tool => tool.function.name === "shell") && nextCall
    if (id) nextCall = undefined
    const call = {index: 0, id, type: "function", function: {name: "shell",
      arguments: JSON.stringify({command: id?.startsWith("guard_") ? guarded : command, description: "Check fixture status"})}}
    res.writeHead(200, {"content-type": "text/event-stream"})
    const base = {id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: "test"}
    for (const data of [
      {choices: [{index: 0, delta: {role: "assistant", ...(id ? {tool_calls: [call]} : {content: "done"})}, finish_reason: null}]},
      {choices: [{index: 0, delta: {}, finish_reason: id ? "tool_calls" : "stop"}]},
      {choices: [], usage: {prompt_tokens: 32, completion_tokens: 8, total_tokens: 40}},
    ]) res.write(`data: ${JSON.stringify({...base, ...data})}\n\n`)
    res.end("data: [DONE]\n\n")
  })
  t.after(async () => {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit")
      server.kill("SIGKILL")
      await exited
    }
    mock.closeAllConnections()
    mock.close()
    rmSync(tmp, {recursive: true, force: true})
  })
  mock.listen(0, "127.0.0.1")
  await once(mock, "listening")
  mkdirSync(home)
  mkdirSync(join(directory, ".muagba/permissions"), {recursive: true})
  const env = {
    PATH: process.env.PATH, HOME: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_MODELS_DEV: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", FIXTURE_API_KEY: "fixture",
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "fixture-password",
  }
  const git = (...args) => execFileSync("git", args, {cwd: directory, env})
  git("init", "-q")
  mkdirSync(join(directory, ".opencode"), {recursive:true})
  writeFileSync(join(directory, ".git/info/exclude"), "\nprobe.data\n")
  writeFileSync(join(directory, "probe.data"), "fixture\n")
  writeFileSync(join(directory, ".gitignore"), readFileSync(new URL("../../template/.gitignore", import.meta.url)))
  git("add", ".gitignore")
  git("-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "fixture")
  writeFileSync(join(directory, "fixture.txt"), "untracked\n")
  writeFileSync(join(directory, ".muagba/manifest.json"), JSON.stringify({
    muagbaVersion:"0.8.0",schemaVersions:{},managedFiles:{},
  }))
  writeFileSync(join(directory, ".muagba/permissions/base.yaml"), `version: 1
allow:
  - shell: "${guarded}"
ask:
  - shell: "git status *"
`)
  writeFileSync(join(directory, "opencode.jsonc"), JSON.stringify({
    plugins: [fileURLToPath(new URL("../../", import.meta.url))],
    model: "fixture/test", smallModel: "fixture/test",
    providers: {fixture: {
      name: "Local fixture", package: "@opencode/ai/providers/openai-compatible",
      settings: {apiKey: "fixture", baseURL: `http://127.0.0.1:${mock.address().port}/v1`},
      models: {test: {name: "Fixture", limit: {context: 64000, output: 4096}}},
    }},
  }))
  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: directory, env, stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  server.stdout.on("data", chunk => { output += chunk })
  server.stderr.on("data", chunk => { output += chunk })
  await once(server, "spawn")
  try {
    const registration = join(env.XDG_STATE_HOME, "opencode/service.json")
    const baseUrl = await eventually(() => /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0], "OpenCode did not start")
    // The isolated serve process does not register itself as the user's daemon.
    mkdirSync(join(env.XDG_STATE_HOME,"opencode"),{recursive:true})
    writeFileSync(registration,JSON.stringify({pid:server.pid,url:baseUrl,password:env.OPENCODE_SERVER_PASSWORD}),
      {mode:0o600,flag:"wx"})
    const client = OpenCode.make({baseUrl, headers: {
      "x-opencode-directory": directory,
      authorization: `Basic ${Buffer.from("opencode:fixture-password").toString("base64")}`,
    }})
    const req = {signal: AbortSignal.timeout(25_000)}
    await client.location.get({location: {directory}}, req)
    const {id: sessionID, projectID} = await client.session.create({
      permissions: [{action: "shell", resource: "git *", effect: "allow"}],
      model: {providerID: "fixture", id: "test"}, location: {directory},
    }, req)
    const pending = () => client.permission.list({sessionID}, req)
    for (const id of ["call_first", "call_repeat"]) {
      nextCall = id
      await client.session.prompt({sessionID, text: `Check status: ${id}`}, req)
      if (id === "call_first") {
        const question = await eventually(async () => (await pending())[0], "Missing shell permission request")
        assert.equal(question.action, "shell")
        assert.ok(question.resources.includes(command))
        assert.ok(question.save.includes("git status *"))
        await client.permission.reply({sessionID, requestID: question.id, decision: "always"}, req)
        const saved = await client.permission.saved.list({projectID}, req)
        assert.ok(saved.some(rule => rule.action === "shell" && rule.resource === "git status *"),
          "OpenCode did not save git status *")
        await eventually(() => records().some(row => row.session === sessionID && row.request === question.id &&
          row.kind === "answer" && row.answer === "always"), "Missing always answer in audit")
      }
      await eventually(async () => {
        assert.deepEqual(await pending(), [], "Unexpected repeat permission request")
        return results.has(id)
      }, `Missing shell result: ${id}`)
      assert.match(results.get(id), /\?\? fixture\.txt/)
      await client.experimental.session.wait({sessionID}, req)
    }
    const rows = records().filter(row => row.session === sessionID)
    assert.ok(rows.some(row => row.kind === "decision" && row.decision === "ask" &&
      row.operation === "git.status" && row.rules.some(rule => rule.group === "ask" && rule.file === ".muagba/permissions/base.yaml")))
    const questions = rows.filter(row => row.kind === "question")
    assert.equal(questions.length, 1)
    assert.ok(rows.some(row => row.saved && row.decision === "allow"))
    assert.equal(questions[0].operation, "git.status")
    assert.deepEqual(rows.filter(row => row.kind === "answer").map(row => row.request), [questions[0].request])
    const [grant] = await client.permission.saved.list({projectID},req)
    await client.permission.saved.remove({id:grant.id},req)
    nextCall = "call_after_revoke"
    await client.session.prompt({sessionID, text:"Check after revoke"},req)
    const again = await eventually(async () => (await pending())[0], "Revocation must restore ask")
    assert.equal(again.action, "shell")
    await client.permission.reply({sessionID,requestID:again.id,decision:"reject"},req)
    await eventually(() => records().some(row => row.request === again.id && row.answer === "reject"),
      "Missing rejection after revocation")

    const guardSession = await client.session.create({
      permissions: [{action:"shell",resource:guarded,effect:"allow"}],
      model: {providerID:"fixture",id:"test"}, location:{directory},
    },req)
    const session = {sessionID:guardSession.id}
    for (const decision of ["once","reject"]) {
      const id = `guard_${decision}`
      nextCall = id
      await client.session.prompt({...session,text:id},req)
      const question = await eventually(async () => (await client.permission.list(session,req))[0],
        "Bash confirmation missing despite ignored file")
      assert.equal(question.action,"muagba_bash_operation")
      assert.deepEqual(question.save, [])
      assert.match(JSON.stringify(question.resources), /probe\.data/)
      await client.permission.reply({...session,requestID:question.id,decision},req)
      await eventually(async () => {
        assert.deepEqual(await client.permission.list(session,req), [], "Duplicate Bash question")
        if (decision === "once") return results.has(id)
        return records().some(row => row.session === session.sessionID &&
          row.kind === "blocked" && row.attempt?.endsWith(`:${id}`))
      }, `Missing result for ${id}`)
      await client.experimental.session.wait(session,req)
      assert.equal(readFileSync(join(directory,"probe.data"),"utf8"),"fixture\n")
    }
    assert.match(results.get("guard_once"), /rmdir.*probe\.data/)
    assert.equal(records().filter(row => row.session === session.sessionID && row.kind === "question").length,2)
    const native = await client.session.create({
      permissions: [{action:"shell",resource:guarded,effect:"ask"}],
      model: {providerID:"fixture",id:"test"}, location:{directory},
    },req)
    const nativeSession = {sessionID:native.id}
    nextCall = "guard_native"
    await client.session.prompt({...nativeSession,text:"guard_native"},req)
    const first = await eventually(async () => (await client.permission.list(nativeSession,req))[0],
      "Missing native confirmation")
    assert.ok(first.resources.includes(guarded))
    await client.permission.reply({...nativeSession,requestID:first.id,decision:"once"},req)
    await eventually(async () => {
      assert.deepEqual(await client.permission.list(nativeSession,req), [], "Repeated question after once")
      return results.has("guard_native")
    }, "Missing execution after once")
  } catch (error) {
    t.diagnostic(output.slice(-1500).replace(/server password \S+/g, "server password [redacted]"))
    t.diagnostic(JSON.stringify({results: [...results], audit: records()}))
    throw error
  }
})
