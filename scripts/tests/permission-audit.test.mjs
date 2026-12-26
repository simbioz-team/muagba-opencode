import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAudit } from "../../src/permissions/audit.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "permission-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = join(root, ".muagba/permissions");
  mkdirSync(settings, { recursive: true });
  const logs = join(root, ".opencode/logs");
  mkdirSync(logs, { recursive: true });
  const configure = (text) =>
    writeFileSync(join(settings, "audit.yaml"), "version: 1\n" + text);
  return {
    root,
    configure,
    logs,
    dir: join(logs, "permission-audit"),
    ...createAudit(root),
  };
}

const base = {
  session: "s",
  parent: "p",
  task: "T-1",
  role: "reader",
  tool: "shell",
  operation: "gh.release.list",
  stage: "evaluate",
  mode: "night",
  model: "vendor/model#high",
  kind: "decision",
  decision: "deny",
};

test("private projection, ordered policy trace, one denial per attempt and no invented prompt", (t) => {
  const { root, dir, write } = fixture(t);
  const secret = "PRIVATE_ARG";
  const rules = [
    {
      file: join(root, ".muagba/permissions/base.yaml"),
      group: "allow",
      position: 1,
      source: "project",
      pattern: secret,
    },
    {
      file: ".muagba/permissions/roles/reader.yaml",
      group: "deny",
      position: 2,
      source: "role",
    },
  ];
  const row = {
    ...base,
    attempt: "a",
    id: "d",
    source: "policy",
    rules,
    command: secret,
    output: secret,
    reason: `echo ${secret}`,
    input: { token: secret },
  };
  assert.equal(write(row), true);
  write(row);
  write({
    ...base,
    kind: "blocked",
    stage: "policy",
    attempt: "a",
    operation: `echo ${secret}`,
  });
  const report = createAudit(root).report();
  assert.equal(report.attempts, 1);
  assert.equal(report.denials, 1);
  assert.equal(report.questions, 0);
  assert.equal(report.events.length, 2);
  assert.equal(
    report.conflicts[0].rules[0].file,
    ".muagba/permissions/base.yaml",
  );
  assert.deepEqual(report.conflicts[0].rules[1], {...rules[1], effect:"deny"});
  assert.equal(report.frequentDenials[0].operation, base.operation);
  assert.ok(
    report.recommendations.every(
      (r) => r.ownerDecisionRequired && r.roles.includes("reader"),
    ),
  );
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(!readFileSync(file, "utf8").includes(secret));
  }
  assert.ok(!JSON.stringify(report).includes(secret));
});

test("parallel requests, redelivery, waits, saved consent and a later question", (t) => {
  const { write, report } = fixture(t);
  const at = Date.now();
  function send(request, offset, answer) {
    const row = {
      ...base,
      source: "opencode",
      request,
      at: at + offset,
      kind: answer ? "answer" : "question",
      decision: undefined,
      answer,
    };
    write(row);
    write({ ...row, at: row.at + 1 });
  }
  send("a", 0);
  send("b", 5);
  send("b", 10, "once");
  send("a", 20, "always");
  send("c", 30);
  send("c", 40, "reject");
  send("d", 50);
  write({ ...base, decision: "allow", saved: true });
  const r = report();
  assert.equal(r.questions, 4);
  assert.equal(r.answers, 3);
  assert.equal(r.saved, 1);
  assert.equal(r.rejected, 1);
  assert.equal(r.unanswered, 1);
  assert.equal(r.denials, 0);
  assert.deepEqual(
    r.waits.map((w) => w.waitMs),
    [20, 5, 10, null],
  );
  assert.deepEqual(
    r.afterAlways.map((e) => e.request),
    ["c", "d"],
  );
  assert.equal(report({ from: at + 30, to: at + 40 }).waits[0].waitMs, 10);
});

test("policy approval is separate from environment blocking; threshold is scoped to the night", (t) => {
  const { configure, write, report } = fixture(t);
  configure("repeatThreshold: 2\n");
  write({ ...base, attempt: "allowed", decision: "allow" });
  write({ ...base, attempt: "allowed", kind: "blocked", stage: "guard" });
  write({ ...base, attempt: "first" });
  write({ ...base, attempt: "first" });
  write({ ...base, attempt: "second", mode: "day" });
  const r = report();
  assert.equal(r.blocked, 1);
  assert.equal(r.attempts, 3);
  assert.equal(r.denials, 2);
  assert.equal(r.repeatedDenials[0].count, 2);
  assert.equal(r.morning.denials.length, 1);
  assert.equal(r.morning.repeatedDenials.length, 0);
  write({ ...base, attempt: "third" });
  assert.equal(report().morning.repeatedDenials[0].count, 2);
});

test("three denials, one model charge; unmatched session expenses are contextual only", (t) => {
  const { logs, write, report, configure } = fixture(t);
  configure("repeatThreshold: 2\n");
  const usage = { sessionID: "s", task: "T-1", id: "s:msg", cost: 0.25 };
  writeFileSync(
    join(logs, "usage.jsonl"),
    [
      usage,
      usage,
      { ...usage, id: "s:other", cost: 1 },
      { ...usage, id: "s:wrong", task: "T-2", cost: 2 },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  for (const attempt of ["a", "b", "c"])
    write({ ...base, attempt, call: "s:msg" });
  write({
    ...base,
    kind: "deferred",
    decision: "ask",
    tool: "plugin",
    call: "wrong",
    taskBlocked: true,
  });
  write({ ...base, mode: "day", decision: "allow", call: "missing" });
  const r = report();
  assert.equal(r.denials, 3);
  assert.equal(r.repeatedDenials[0].count, 3);
  assert.equal(r.morning.denials.length, 3);
  assert.equal(r.morning.deferred.length, 1);
  assert.deepEqual(r.morning.blockedTasks, ["T-1"]);
  assert.equal(r.switches.length, 1);
  assert.equal(r.costs.calls.length, 1);
  assert.equal(r.costs.recordedUSD, 0.25);
  const context = report({ tool: "plugin" }).costs;
  assert.equal(context.recordedUSD, null);
  assert.equal(context.sessionContext[0].recordedUSD, 3.25);
  for (const filter of [
    "session",
    "role",
    "task",
    "parent",
    "model",
    "stage",
    "mode",
    "project",
    "operation",
  ])
    assert.equal(report({ [filter]: "missing" }).events.length, 0);
  assert.equal(
    report({ project: r.project, mode: "night", tool: "shell", task: "T-1" })
      .events.length,
    3,
  );
});

test("retention prunes only expired audit days; invalid settings cannot purge history", (t) => {
  const { logs, dir, write, report, configure } = fixture(t);
  const foreign = fixture(t);
  const old = { ...base, at: Date.now() - 3 * 86400000 };
  foreign.write(old);
  write(old);
  write(base);
  const files = [
    join(dir, "permissions.local.json"),
    join(logs, "usage.jsonl"),
  ];
  for (const file of files) writeFileSync(file, "", { mode: 0o600 });
  configure("retentionDays: 0\n");
  assert.equal(write(base), false);
  assert.match(report().warnings.join(" "), /audit.yaml/);
  assert.equal(readdirSync(dir).length, 3);
  configure("retentionDays: 1\n");
  assert.equal(report().events.length, 1);
  assert.equal(readdirSync(dir).length, 2);
  for (const file of files) assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(foreign.report().events.length, 1);
});

test("unavailable, linked or damaged logs yield safe diagnostics", (t) => {
  const a = fixture(t);
  const b = fixture(t);
  assert.ok(a.report().warnings.length);
  symlinkSync(a.dir, b.dir);
  assert.equal(b.write(base), false);
  assert.match(b.report().warnings.join(" "), /недоступен/);
  assert.deepEqual(readdirSync(a.dir), []);
  a.write({ ...base, kind: "error" });
  appendFileSync(join(a.dir, readdirSync(a.dir)[0]), "PRIVATE_ARG\n");
  const r = a.report();
  assert.match(r.warnings.join(" "), /Повреждённая/);
  assert.ok(!JSON.stringify(r).includes("PRIVATE_ARG"));
  assert.equal(r.events[0].source, "unknown");
});
