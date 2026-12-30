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
      `${main} diff -U0 -- opencode.jsonc`,
      `${main} diff --stat HEAD -- src/permissions/layers.ts .muagba/manifest.json .muagba/config.yaml .muagba/defaults/permissions/crazyMode.yaml`,
      "date -u",
      "AUDIT_ROLE=reviewer-deep python3 audit-2683.py",
      "ONLY=1221,1239,1270,1290 python3 audit-2683.py",
      "node_modules/.bin/eslint src/permissions/decision.ts src/permissions/layers.ts scripts/tests/permission-monitor.test.mjs",
      "cat ../../../.muagba/orchestration/review.yaml",
      "cat ../../../.muagba/defaults/orchestration/review.yaml ../../../.muagba/defaults/orchestration/execution.yaml",
      "node_modules/.bin/eslint src/configuration/manifest.ts scripts/tests/permission-update.test.mjs",
      "node_modules/.bin/eslint src/permissions/decision.ts src/project-permission-hooks.ts scripts/tests/permission-monitor.test.mjs scripts/tests/project-permissions.test.mjs",
      "cat ../../../.muagba/orchestration/config.yaml", "git config --get core.hooksPath", `${check} --durations=15 -q`]],
    [false, [`${tree} restore --worktree -- opencode.jsonc`, `${tree} diff --output=opencode.jsonc`,
      `${tree} diff --check --output=opencode.jsonc`, `${main} restore -- .muagba/orchestration/parallelism.yaml`,
      `${main} diff --exit-code --output=other -- .muagba/orchestration/parallelism.yaml`,
      `${main} diff -U0 --output=other -- opencode.jsonc`,
      `${main} diff --stat HEAD -- src/permissions/layers.ts .muagba/manifest.json .muagba/config.yaml .muagba/defaults/permissions/crazyMode.yaml .env`,
      "date -u --set=now", "AUDIT_ROLE=reviewer-deep python3 other.py",
      "ONLY=1221,1239,1270,1290 python3 audit-2683.py --write",
      "node_modules/.bin/eslint src/permissions/decision.ts src/permissions/layers.ts scripts/tests/permission-monitor.test.mjs --fix",
      "cat ../../../.muagba/orchestration/review.yaml .env",
      "node_modules/.bin/eslint src/configuration/manifest.ts scripts/tests/permission-update.test.mjs --fix",
      "cat ../../../.muagba/orchestration/config.yaml .env", "git config core.hooksPath other",
      "uv run --locked --offline --no-sync other", "gh run rerun 123 --failed"]],
  ]) {
    for (const command of commands) {
      assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect==="allow",expected,command)
      assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),expected,command)
    }
  }
})

test("release audit permits only the reviewed GET and lint invocation", () => {
  const comments = "gh api 'repos/simbioz-team/muagba-opencode/issues/comments?since=2026-12-30T06:28:00Z' --jq '.[]|[.html_url,.body[:360]]'"
  const lint = "node_modules/.bin/eslint src/permissions/decision.ts scripts/tests/permission-monitor.test.mjs"
  const updateLint = "node_modules/.bin/eslint scripts/tests/permission-update.test.mjs"
  for (const command of [comments,lint,updateLint,updateLint+" --fix",comments+" -X POST",comments+" -f body=x",
    comments.replace("comments?", "other?"),lint+" --fix",lint+" --config other"]) {
    const expected = command===comments || command===lint || command===updateLint
    assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect==="allow",expected,command)
    assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),expected,command)
  }
})

test("temporary worktree reads cannot grant extra Git arguments", () => {
  const dir="/home/test/.local/share/opencode/worktree/project/review"
  for (const tail of ["status -sb","diff --stat","diff -- opencode.jsonc","rev-parse HEAD --git-common-dir"]) {
    for (const path of [dir,dir+" other",dir+"\tother","/tmp other "+dir]) {
      const command=`git -C ${path} ${tail}`
      assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect,
        path===dir?"allow":"ask",command)
      assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),false)
    }
  }
  const compare=`cmp ${dir}/opencode.jsonc /home/test/.local/state/muagba/backups/Q-169/review/opencode.jsonc`
  for (const command of [compare,compare.replace("review/", "review/other "),compare+" .env",compare.replace("review/", "review/\t")]) {
    assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect==="allow",command===compare,command)
    assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),false)
  }
})

test("the guards wrapper permits status only", () => {
  for (const prefix of ["./.opencode/guards","../../../.opencode/guards"]) {
    for (const arg of ["status","on","off","status off"]) {
      const command=`${prefix} ${arg}`
      assert.equal(config.findLast(r=>r.action==="shell" && permissionMatches(r.resource,command,true))?.effect==="allow",arg==="status")
      assert.equal(profile.allow.some(r=>r.shell && ruleMatches(r.shell,command)),arg==="status")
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
