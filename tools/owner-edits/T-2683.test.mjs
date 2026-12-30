import assert from "node:assert/strict"
import {execFileSync} from "node:child_process"
import {readFileSync} from "node:fs"
import {resolve} from "node:path"
import {test} from "node:test"
import {parse} from "yaml"
import {readPermissionRules} from "../../src/permissions-config.ts"
import {permissionMatches} from "../../src/policy.ts"
import {ruleMatches} from "../../src/night.ts"

const config = readPermissionRules(readFileSync(new URL("../../opencode.jsonc", import.meta.url), "utf8"))
const profile = parse(execFileSync(process.execPath, [resolve(import.meta.dirname, "T-2683.mjs")], {encoding:"utf8"}))
const native = action => config.findLast(rule => permissionMatches(rule.action, action))?.effect
const granted = action => profile.allow.some(rule => permissionMatches(Object.keys(rule)[0], action))

test("report access is limited to one reviewed file in both policies", () => {
  const dir = "/tmp/muagba-config-9gjudbdy"
  for (const name of ["04-env.csv","03-probes.csv"]) {
    const report = `${dir}/${name}`
    for (const command of [`cat ${report}`,`cat ${report} .env ${report}`,
      `cat ${report}\tother ${report}`,`cat ${dir}/../private/${name}`,`cat ${dir}/sub/${name}`]) {
      const expected = command === `cat ${report}`
      assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect==="allow",expected,command)
      assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),expected,command)
    }
  }
})

test("release checks allow reviewed reads without enabling writes or CI restarts", () => {
  const tree = "git -C .opencode/worktrees/release-090"
  const main = "git -C ../../.."
  const check = "uv run --locked --offline --no-sync pytest"
  for (const [expected, commands] of [
    [true, [`${tree} status --short --branch`, `${tree} diff --check origin/main...HEAD`,
      `${main} rev-parse --abbrev-ref HEAD`, `${main} ls-files --stage .muagba/orchestration/parallelism.yaml`,
      "cat ../../../.muagba/orchestration/config.yaml", "git config --get core.hooksPath", `${check} --durations=15 -q`]],
    [false, [`${tree} restore --worktree -- opencode.jsonc`, `${tree} diff --output=opencode.jsonc`,
      `${tree} diff --check --output=opencode.jsonc`, `${main} restore -- .muagba/orchestration/parallelism.yaml`,
      `${main} diff --exit-code --output=other -- .muagba/orchestration/parallelism.yaml`,
      "cat ../../../.muagba/orchestration/config.yaml .env", "git config core.hooksPath other",
      "uv run --locked --offline --no-sync other", "gh run rerun 123 --failed"]],
  ]) {
    for (const command of commands) {
      assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect==="allow",expected,command)
      assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),expected,command)
    }
  }
})

test("temporary worktree reads cannot grant extra Git arguments", () => {
  const dir="/home/test/.local/share/opencode/worktree/project/review"
  for (const tail of ["status -sb","diff --stat","diff -- opencode.jsonc"]) {
    for (const path of [dir,dir+" other",dir+"\tother","/tmp other "+dir]) {
      const command=`git -C ${path} ${tail}`
      assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect,
        path===dir?"allow":"ask",command)
      assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),false)
    }
  }
})

test("setup uses the daytime build fallback, without a permanent role grant", () => {
  assert.equal(native("muagba_setup_configuration"), "allow")
  assert.equal(granted("muagba_setup_configuration"), false)
})

test("owner Narta reads are explicit; writes and unknown methods still require approval", () => {
  const reads = config.filter(rule => rule.action.startsWith("narta_") && rule.effect === "allow")
  assert.equal(reads.length, 36)
  for (const {action} of reads) {
    assert.doesNotMatch(action, /[*?]/)
    assert.equal(native(action), "allow")
    assert.equal(granted(action), true)
  }
  for (const name of ["create_tasks","take_task","update_task","confirm_criteria","resolve_question",
    "transition_task","post_message","open_process_draft","take_tool_request","unknown"]) {
    assert.equal(native("narta_" + name), "ask")
    assert.equal(granted("narta_" + name), false)
  }
})
