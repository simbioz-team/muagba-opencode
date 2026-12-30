import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  snapshot,
  evaluate,
  criteriaTool,
  criteriaRun,
} from "../../src/orchestration/criteria.ts";

const task = "8a24d7f1-e75c-429e-9fb0-57b3447e4bb9";
test("shared plan resolves both card UUIDs under the active coordinator scope", () => {
  const binding = { task: "T-2662", assignment: "shared", run: "test" };
  const engine = {
    binding: () => binding,
    control(scope, sid, action, card) {
      assert.deepEqual(scope, binding);
      assert.equal(sid, "main");
      assert.equal(action, "status");
      return card.task;
    },
  };
  for (const id of [task, "8a24d7f1-e75c-429e-9fb0-57b3447e4bba"])
    assert.equal(criteriaRun(engine, { ...binding, task: id }, "main"), id);
  assert.throws(() => criteriaRun(engine, { task }, "main"));
});
const criteria = ["Схема", "История"].map((statement, i) => ({
  id: String(i),
  statement,
  verification_method: "TUI",
}));
const source = { task, criteria, head: "a".repeat(40), independent: false };
const result = (s) =>
  snapshot(s).criteria.map(({ id }) => ({
    id,
    revision: snapshot(s).revision,
    method: "tmux",
    result: "pass",
    evidence: `экран ${id}`,
  }));

test("one verdict per criterion, no missing, duplicate, stale or empty proof", () => {
  const rows = result(source);
  assert.equal(evaluate(source, rows).ready, true);
  assert.equal(evaluate(source, rows).ready, true);
  assert.throws(() => evaluate(source, [rows[0], rows[0]]));
  assert.throws(() => snapshot({ ...source, criteria: [] }));
  for (const s of [
    { ...source, head: "b" },
    { ...source, criteria: [...criteria, { id: "2", statement: "new" }] },
    {
      ...source,
      criteria: criteria.map((c) => ({ ...c, verification_method: "API" })),
    },
  ])
    assert.equal(evaluate(s, rows).ready, false);
  for (const r of [
    rows.slice(1),
    [rows[0], { ...rows[1], evidence: " " }],
    [rows[0], { ...rows[1], result: "fail" }],
  ]) {
    const report = evaluate(source, r);
    assert.equal(report.ready, false);
    assert.equal(report.results.length, 2);
    assert.match(report.table, /Готовность: нет/);
  }
});

test("independent acceptance requires a different verified session and exact criterion evidence", () => {
  const s = { ...source, independent: true };
  const rows = result(s).map((r) => ({ ...r, step: "a" }));
  const attempt = {
    route: { writer: false },
    head: s.head,
    sessionID: "other",
    status: "accepted",
    evidence: rows
      .map((r) => `${r.id}: ${r.result}: ${r.method}: ${r.evidence}`)
      .join("\n"),
  };
  const run = {
    complete: true,
    coordinator: "main",
    steps: [{ id: "a", kind: "acceptance", attempts: [attempt] }],
  };
  assert.equal(evaluate(s, rows).ready, false);
  assert.equal(evaluate(s, rows, run).ready, true);
  assert.equal(
    evaluate(
      s,
      rows.map((r) => ({ ...r, method: "Playwright" })),
      run,
    ).ready,
    false,
  );
  assert.equal(
    evaluate(
      source,
      result(source).map((r) => ({ ...r, method: "unit (без E2E)" })),
    ).ready,
    false,
  );
  for (const changes of [
    { sessionID: "main" },
    { head: "old" },
    { status: "checking" },
    { evidence: "tests passed" },
    { route: { writer: true } },
  ]) {
    const copy = structuredClone(run);
    Object.assign(copy.steps[0].attempts[0], changes);
    assert.equal(evaluate(s, rows, copy).ready, false);
  }
});

test("human, E2E and unfinished independent checks cannot be credited by the coordinator", () => {
  for (const verification_method of ["human", "E2E"]) {
    const s = {
      ...source,
      criteria: [{ ...criteria[0], verification_method }],
    };
    assert.equal(
      evaluate(
        s,
        result(s).map((r) => ({ ...r, method: "unit", evidence: "ok" })),
      ).ready,
      false,
    );
  }
  assert.equal(
    evaluate({ ...source, independent: true }, []).routeComplete,
    false,
  );
});

test("Narta: fresh MCP card, actual table, submission and failure closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "criteria-"));
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  const commit = () =>
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "test",
      "--allow-empty",
    );
  commit();
  const messages = [];
  let duringPublish;
  const plugin = criteriaTool(
    {
      session: {
        synthetic: (m) => {
          messages.push(m);
          duringPublish?.();
        },
      },
    },
    root,
    (input) => input.run ? {steps:[{kind:"acceptance",attempts:[]}],complete:false} : undefined,
  );
  let tool;
  plugin.register({
    add(t) {
      tool = t;
    },
  });
  const sessionID = "s";
  const call = async (input) =>
    JSON.parse(
      (
        await tool.execute(
          { task, independent: false, ...input },
          { sessionID },
        )
      ).content,
    );
  const confirmed = criteria.map((c) => ({
    ...c,
    confirmed_at: "2026-12-29T11:00:00Z",
  }));
  const read = (list = confirmed) =>
    plugin.observe({
      sessionID,
      tool: "get_task",
      info: { options: { namespace: "narta-agent" } },
      status: "completed",
      result: { output: { data: { fields: { id: task }, criteria: list } } },
    });
  const submit = (checked) =>
    plugin.before({
      sessionID,
      tool: "narta-agent_submit_for_review",
      input: { task_id: task, summary: { checked } },
    });
  assert.throws(() => submit("tests passed"));
  await call({ task: "local", local: criteria });
  await assert.rejects(call({ task: "local", local: criteria.slice(1) }));
  await assert.rejects(call({ local: criteria }));
  const other = "8a24d7f1-e75c-429e-9fb0-57b3447e4bba";
  const unconfirmed = () =>
    plugin.observe({
      sessionID,
      tool: "narta-agent_get_task",
      status: "completed",
      result: { output: { data: { fields: { id: other }, criteria } } },
    });
  unconfirmed();
  const pending = await call({ task: other });
  assert.equal(pending.independent, true);
  unconfirmed();
  assert.equal(
    (await call({ task: other, results: result(pending) })).ready,
    false,
  );
  const managed = {task:other,assignment:"review",run:"first",independent:true};
  unconfirmed();
  await assert.rejects(call({...managed,results:result(pending)}), /Маршрут/);
  unconfirmed();
  assert.equal((await call(managed)).independent,true);
  for (const change of [{task:other},{...managed,run:"second"},{...managed,independent:false}]) {
    unconfirmed();
    await assert.rejects(call(change), /Маршрут/);
  }
  read();
  const initial = await call({});
  const results = result(initial);
  await assert.rejects(call({ results }));
  read([...criteria, { id: "9", statement: "added" }]);
  const changed = await call({ results });
  assert.equal(changed.ready, false);
  assert.throws(() => submit(changed.table));
  read();
  const report = await call({ results });
  assert.equal(report.ready, true);
  assert.equal(messages.at(-1).description, report.table);
  assert.throws(() => submit("tests passed"));
  submit(report.table);
  plugin.observe({
    sessionID: "other",
    tool: "narta-agent_get_task",
    status: "completed",
    result: {
      output: { data: { fields: { id: task }, criteria: criteria.slice(1) } },
    },
  });
  assert.throws(() => submit(report.table));
  read();
  await call({ results });
  const failure = () =>
    plugin.observe({
      sessionID,
      tool: "narta-agent_get_task",
      input: { task_id: task },
      status: "failed",
    });
  failure();
  unconfirmed();
  await assert.rejects(call({ task: "another", local: criteria }));
  assert.throws(() => submit(report.table));
  for (const revoke of [
    failure,
    () =>
      plugin.observe({
        sessionID: "other",
        tool: "narta-agent_session_brief",
        status: "completed",
        result: {
          output: {
            data: {
              task: { fields: { id: task }, criteria: criteria.slice(1) },
            },
          },
        },
      }),
  ]) {
    read();
    duringPublish = revoke;
    await assert.rejects(call({ results }), /при публикации/);
    assert.match(messages.at(-1).text, /Отчёт отозван.*\nГотовность: нет$/);
    assert.equal(messages.at(-1).description, messages.at(-1).text);
    assert.throws(() => submit(report.table));
    duringPublish = undefined;
  }
  read();
  await call({ results });
  commit();
  assert.throws(() => submit(report.table));
});
