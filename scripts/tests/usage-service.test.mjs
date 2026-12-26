import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runtimePaths } from "../../src/shared/runtime-paths.ts";
import { usageService } from "../../src/usage/service.ts";

const model = { providerID: "p", id: "m", variant: "high" };
const tokens = {
  input: 4,
  output: 2,
  reasoning: 1,
  cache: { read: 3, write: 6 },
};
const request = {
  model,
  agent: "real",
  kind: "primary",
  sessionID: "s",
  headers: { token: "PRIVATE" },
};
const step = (phase, data = {}) => ({
  type: `session.step.${phase}`,
  created: 30,
  data: { sessionID: "s", assistantMessageID: "a", ...data },
});
function setup(overrides = {}, run) {
  const calls = [],
    warnings = [];
  const service = usageService(
    {
      root: "/project",
      projectID: "project",
      paths: {},
      session: async (id) => ({
        agent: "session",
        projectID: id === "foreign" ? "other" : "project",
        location: { directory: "/project" },
        parentID: "boss",
      }),
      models: async () => [
        {
          ...model,
          cost: [{ input: 1 }],
          limit: { context: 500 },
          headers: request.headers,
        },
      ],
      warn: (op) => warnings.push(op),
      ...overrides,
    },
    run ??
      (async (_, input) => {
        calls.push(input);
        return "{}";
      }),
  );
  return { ...service, calls, warnings };
}

test("parallel preflight waits for one prepare; ordinary calls are private and scoped", async () => {
  const { request: prepare, calls, record, warnings } = setup();
  await prepare({ ...request, sessionID: "foreign" });
  assert.equal(calls.length, 0);
  await Promise.all([
    prepare(request),
    prepare({ ...request, sessionID: "s2" }),
  ]);
  assert.deepEqual(calls, [
    {
      action: "prepare",
      model: "p/m#high",
      catalog: { cost: [{ input: 1 }], contextWindow: 500 },
    },
  ]);
  record(step("started", { model, agent: "current", started: 10 }));
  const failed = step("failed", { error: { message: "PRIVATE" } });
  await Promise.all([record(failed), record(failed)]);
  await record(step("ended", { sessionID: "foreign", tokens }));
  assert.equal(calls.length, 2);
  const [row] = calls[1].rows;
  assert.equal(row.id, "s:a");
  assert.equal(row.task, null);
  assert.equal(row.role, "current");
  assert.equal(row.agent, "current");
  assert.equal(row.failed && row.missingTokens, true);
  assert.equal(row.durationMs, 20);
  assert.equal(row.contextWindow, 500);
  assert.deepEqual(row.prepared, {});
  assert.equal(row.parentID, "boss");
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE/);
  assert.deepEqual(warnings, []);
});

test("take plan from start or completion; ignore cumulative and duplicate auxiliary usage", async () => {
  let binding;
  const {
    record,
    calls,
    request: prepare,
  } = setup({ engine: { binding: () => binding } });
  record(step("started", { model, agent: "real", started: 2 }));
  binding = { role: "coordinator", task: "T-42" };
  await record(step("ended", { tokens }));
  record(
    step("started", {
      model,
      agent: "real",
      started: 4,
      assistantMessageID: "b",
    }),
  );
  binding = undefined;
  await record(step("ended", { tokens, assistantMessageID: "b" }));
  for (const kind of ["title", "generate", "compaction"]) {
    await prepare({ ...request, kind });
    const data = { sessionID: "s", source: kind, tokens, text: "PRIVATE" };
    await record({ type: "session.usage.updated", data, id: "sum" });
    await record({
      type: "session.usage.recorded",
      data,
      id: kind,
      created: Date.now(),
    });
    if (kind === "compaction")
      await record({
        type: "session.compaction.ended",
        id: "compact",
        data,
        created: Date.now(),
      });
  }
  const rows = calls.flatMap((c) => c.rows ?? []);
  assert.deepEqual(
    rows.map((r) => r.id),
    ["s:a", "s:b", "title", "generate", "compact"],
  );
  assert.ok(
    rows.every(
      (r) =>
        r.model === "p/m#high" &&
        r.agent === "real" &&
        r.read === 3 &&
        r.write === 6,
    ),
  );
  assert.ok(
    rows
      .slice(0, 2)
      .every((r) => r.role === "coordinator" && r.task === "T-42"),
  );
  assert.equal(rows.at(-1).source, "compaction");
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test("price snapshot belongs to its request, with a fallback for hookless compaction", async () => {
  let version = 0;
  const rows = [];
  const { request: prepare, record } = setup({}, async (_, input) => {
    if (input.action === "prepare")
      return JSON.stringify({ priceVersion: ++version });
    rows.push(...input.rows);
  });
  await prepare(request);
  await prepare({ ...request, sessionID: "other" });
  await record(step("ended", { sessionID: "other", tokens }));
  await record(step("ended", { tokens }));
  await record({
    type: "session.compaction.ended",
    id: "c",
    created: 30,
    data: { sessionID: "s", model, tokens },
  });
  assert.deepEqual(
    rows.map((row) => row.prepared.priceVersion),
    [2, 1, 3],
  );
});

test("inherit the parent's Narta task only outside a managed plan", async () => {
  let binding;
  const { record, tracker, calls } = setup({
    engine: { binding: () => binding },
  });
  tracker.observe({
    status: "completed",
    sessionID: "boss",
    tool: "narta-agent_take_task",
    result: { output: { data: { key: "T-32" } } },
  });
  const pending = record(step("failed"));
  tracker.observe({
    status: "completed",
    sessionID: "boss",
    tool: "narta-agent_take_task",
    result: { output: { data: { key: "T-77" } } },
  });
  await pending;
  binding = { role: "worker", task: "T-41" };
  await record(step("failed", { assistantMessageID: "b" }));
  assert.equal(calls[0].rows[0].nartaTask, "T-32");
  assert.equal(calls[1].rows[0].nartaTask, null);
  assert.equal(calls[1].rows[0].task, "T-41");
});

test("only the session's Location may preflight or append, even without event.location", async () => {
  const { request: prepare, record, calls } = setup({ root: "/main" });
  await prepare(request);
  await record(step("ended", { tokens }));
  await record({
    type: "session.usage.recorded",
    id: "title",
    created: 30,
    location: { directory: "/project" },
    data: { sessionID: "s", source: "title", tokens },
  });
  assert.deepEqual(calls, []);
});

test("recover exactly one auxiliary delta, not the assistant, compaction, or a late recorded event", async () => {
  const totals = (n) => ({
    input: n,
    output: n,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  });
  const {
    record,
    request: prepare,
    calls,
  } = setup({
    session: async () => ({
      location: { directory: "/project" },
      projectID: "project",
      tokens: totals(10),
      cost: 1,
    }),
  });
  const update = (n) => ({
    type: "session.usage.updated",
    id: `u${n}`,
    created: Date.now(),
    data: { sessionID: "s", tokens: totals(n), cost: n / 10 },
  });
  await prepare({ ...request, kind: "title", agent: "title" });
  await prepare(request);
  await record(update(15));
  record(step("started", { model, started: 10 }));
  await record(step("ended", { tokens: totals(3), cost: 0.3 }));
  await record(update(18));
  await record(update(18));
  await record({
    type: "session.usage.recorded",
    id: "late",
    created: Date.now(),
    data: {
      sessionID: "s",
      source: "title",
      tokens: totals(5),
      cost: 0.5,
    },
  });
  await prepare({ ...request, kind: "compaction" });
  await record(update(23));
  await record({
    type: "session.compaction.ended",
    id: "c",
    created: Date.now(),
    data: {
      sessionID: "s",
      tokens: totals(5),
      cost: 0.5,
      model,
    },
  });
  const rows = calls.flatMap((c) => c.rows ?? []);
  assert.deepEqual(
    rows.map((r) => [r.source, r.input, r.role]),
    [
      ["assistant", 3, "real"],
      ["title", 5, "real"],
      ["compaction", 5, "real"],
    ],
  );
  assert.equal(rows[1].agent, "title");
  assert.equal(rows[1].cost, 0.5);
});

test("generate requires positive observed usage; direct events win before totals", async () => {
  const {
    record,
    request: prepare,
    calls,
  } = setup({
    session: async () => ({
      location: { directory: "/project" },
      projectID: "project",
      tokens,
      cost: 0,
    }),
  });
  const data = { sessionID: "s", tokens, cost: 0 };
  await prepare({ ...request, kind: "generate" });
  await record({
    type: "session.usage.updated",
    id: "same",
    created: 30,
    data,
  });
  await record({
    type: "session.usage.recorded",
    id: "real",
    created: 31,
    data: { ...data, source: "generate" },
  });
  await record({
    type: "session.usage.updated",
    id: "later",
    created: 32,
    data: { ...data, tokens: { ...tokens, input: 9 } },
  });
  assert.deepEqual(
    calls.flatMap((c) => c.rows ?? []).map((r) => r.id),
    ["real"],
  );
});

test("defer title until a failed step's replay and keep the original task across both writes", async () => {
  const usage = (input) => ({
    input,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  });
  const {
    request: prepare,
    record,
    tracker,
    calls,
    warnings,
  } = setup({
    session: async () => ({
      location: { directory: "/project" },
      projectID: "project",
      tokens: usage(0),
      cost: 0,
    }),
  });
  const take = (key) =>
    tracker.observe({
      status: "completed",
      sessionID: "s",
      tool: "narta-agent_take_task",
      result: { output: { data: { key } } },
    });
  take("T-1");
  await prepare({ ...request, kind: "title" });
  await prepare(request);
  await record(step("failed"));
  await record({
    type: "session.usage.updated",
    id: "u",
    created: Date.now(),
    data: { sessionID: "s", tokens: usage(15), cost: 0 },
  });
  const pending = calls.flatMap((c) => c.rows ?? []);
  take("T-2");
  await record(step("failed", { tokens: usage(10), cost: 0 }));
  const rows = new Map(
    calls.flatMap((c) => c.rows ?? []).map((row) => [row.id, row]),
  );
  assert.equal(
    [...rows.values()].reduce((sum, r) => sum + r.input, 0),
    15,
  );
  assert.equal(pending.length, 1);
  assert.equal(pending[0].missingTokens, true);
  assert.ok(warnings.includes("ambiguous-usage"));
  assert.equal(rows.get("s:a").input, 10);
  assert.equal(rows.get("s:a").nartaTask, "T-1");
  assert.equal(rows.get("u").input, 5);
  assert.equal(rows.get("u").source, "title");
  assert.equal(rows.get("u").nartaTask, "T-1");
});

test("a missing-token row can be completed; skipped rows signal and permit retries", async () => {
  const rows = [];
  const { record, warnings } = setup({}, async (_, req) => {
    if (req.action === "prepare") return "{}";
    rows.push(...req.rows);
    return JSON.stringify({ skipped: rows.length === 2 ? 1 : 0 });
  });
  record(step("started", { model, agent: "worker", started: 10 }));
  await record(step("failed"));
  await record(step("failed", { tokens }));
  await record(step("failed", { tokens }));
  assert.deepEqual(
    rows.map((r) => r.missingTokens),
    [true, false, false],
  );
  assert.equal(rows[1].model, "p/m#high");
  assert.equal(rows[1].started, 10);
  assert.deepEqual(warnings, ["append"]);
});

test("failed prepare and append signal errors but do not poison retries", async () => {
  const seen = new Set();
  const {
    request: prepare,
    record,
    warnings,
  } = setup({}, async (_, { action, rows }) => {
    if (action === "append" && !seen.has(action))
      assert.equal(rows[0].prepared, null);
    if (!seen.has(action)) {
      seen.add(action);
      throw new Error("PRIVATE");
    }
    return "{}";
  });
  await prepare(request);
  await prepare(request);
  await record(step("failed"));
  await record(step("failed"));
  assert.deepEqual(warnings, ["prepare", "append"]);
});

test("step reports use the validated hierarchy and retain managed metadata", async () => {
  const key = ["T-1", "job", "run", "s"];
  const task = { title: "Implement", kind: "code", parent: "root" };
  const engine = {
    accounting: () => ({
      usage: [],
      parents: new Map([[JSON.stringify(key), "root"]]),
      steps: new Map([[JSON.stringify(key), task]]),
      warnings: [],
    }),
  };
  const { tool } = setup({ engine }, async (_, req) => {
    assert.equal(req.parents[JSON.stringify(key)], "root");
    return JSON.stringify({ groups: [{ dimension: "step", key }] });
  });
  const { content } = await tool.execute({ groupBy: "step" });
  assert.deepEqual(JSON.parse(content).groups, [
    { dimension: "step", key, ...task },
  ]);
});

test("report without routing waits for writes and merges old JSONL ids once", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "usage-service-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".opencode/logs"), { recursive: true });
  const paths = runtimePaths(root);
  const legacy = {
    at: 1,
    sessionID: "s",
    role: "legacy",
    input: 1,
    output: 2,
    reasoning: 0,
    read: 0,
    write: 0,
  };
  writeFileSync(
    paths.usage,
    ["s:a", "old"].map((id) => JSON.stringify({ ...legacy, id })).join("\n") +
      "\n",
  );
  const { tool, record } = usageService({
    root,
    paths,
    projectID: "project",
    session: async () => ({
      projectID: "project",
      agent: "real",
      location: { directory: root },
    }),
    warn: assert.fail,
  });
  record(step("started", { started: 10 }));
  record(step("ended", { tokens }));
  assert.equal(tool.name, "muagba_cost");
  const detail = JSON.parse((await tool.execute({ format: "detail" })).content);
  assert.equal(detail.total.calls, 2);
  assert.equal(detail.calls.find((c) => c.id === "s:a").input, 4);
  const csv = await tool.execute({ format: "csv", agent: "real" });
  assert.equal(csv.content.trim().split("\n").length, 2);
});
