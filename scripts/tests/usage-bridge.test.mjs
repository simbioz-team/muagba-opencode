import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ledger } from "../../src/usage/bridge.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "usage $; "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localSettings = join(root, "local");
  const paths = { localSettings, usage: join(root, "usage.jsonl") };
  return {
    root,
    localSettings,
    configure(text) {
      mkdirSync(localSettings, { recursive: true });
      writeFileSync(join(localSettings, "usage.yaml"), text);
    },
    run: (request, options) => ledger(paths, request, options),
  };
}

test("optional settings, concurrent append, detail and CSV via SQLite", async (t) => {
  const { root, run } = fixture(t);
  const request = {
    action: "append",
    rows: [{ id: "ид", at: 1, task: "T-21" }],
  };
  const results = await Promise.all([run(request), run(request)]);
  assert.deepEqual(results.map((r) => JSON.parse(r).inserted).sort(), [0, 1]);
  assert.ok(existsSync(join(root, "usage.sqlite3")));
  assert.match(await run({ action: "report", format: "csv" }), /ид.*T-21/);
  await assert.rejects(run({ action: "bad" }), /Unknown ledger action/);
});

test("offline tracker fallback is strict and never resolves ambiguous bindings", async (t) => {
  const { run, configure } = fixture(t);
  const row = {
    sessionID: "s",
    parentID: "p",
    task: null,
    nartaTask: "T-2541",
  };
  await run({
    action: "append",
    rows: [
      { ...row, id: "a", at: 1 },
      { ...row, id: "b", at: 2, nartaTask: "see T-1" },
      { ...row, id: "c", at: 3, nartaTask: "T-2x" },
      { ...row, id: "d", at: 4, task: "T-3" },
    ],
  });
  const read = async () =>
    JSON.parse(await run({ action: "report", format: "detail" })).calls.map(
      (c) => c.nartaTask,
    );
  assert.deepEqual(await read(), ["T-2541", null, null, "T-3"]);
  configure(`bindings:
  - {sessionID: s, from: 5, nartaTask: T-4}
  - {sessionID: p, from: 6, nartaTask: T-5}
`);
  await run({
    action: "append",
    rows: [
      { ...row, id: "e", at: 5 },
      { ...row, id: "f", at: 6 },
    ],
  });
  assert.deepEqual(await read(), ["T-2541", null, null, "T-3", "T-4", null]);
});

test("apiModel accepts provider/id but excludes manual prices and free plans", async (t) => {
  const { run, configure } = fixture(t);
  const prepare = () => run({ action: "prepare", model: "p/m" });
  for (const fields of [
    "apiModel: missing-provider",
    "apiModel: 'api/model#variant'",
    "apiModel: api/model, free: true",
    "apiModel: api/model, cost: [{input: 1, output: 2}]",
    "free: true, cost: [{input: 1, output: 2}]",
  ]) {
    configure(`plans: {p/m: {${fields}}}`);
    await assert.rejects(prepare(), /usage.yaml/);
  }
  configure("plans: {p/m: {apiModel: api/model, free: false}}");
  const warning = t.mock.method(console, "warn", () => {});
  await run({ action: "append", rows: [{ id: "api", at: 1, model: "p/m" }] });
  assert.equal(warning.mock.callCount(), 0);
});

test("manual plan and unambiguous binding at call start are frozen on append", async (t) => {
  const { run, configure } = fixture(t);
  configure(`plans:
  p/m:
    subscription: Pro
    monthlyUSD: 20
    cost: [{input: 2, output: 4, cache: {read: 1, write: 3}}]
    peak: {days: [4], timezone: UTC, start: "00:00", end: "01:00", multiplier: 1.5}
bindings:
  - {sessionID: child, from: 10, until: 20, nartaTask: T-5, assignment: part}
  - {sessionID: parent, from: 15, nartaTask: T-6}
`);
  const model = "p/m#high";
  assert.equal(
    JSON.parse(await run({ action: "prepare", model })).priceSource,
    "manual",
  );
  const rows = [9, 10, 15, 20, null, 16, 10, 10].map((started, i) => ({
    id: `${i}`,
    sessionID: "child",
    parentID: "parent",
    at: 30 + i,
    started,
    task: ["T-123", "work T-99", "T-2 and T-3"][i - 5] ?? "internal",
    model,
    input: 1_000_000,
    output: 0,
    reasoning: 0,
    read: 0,
    write: 0,
  }));
  await run({ action: "append", rows });
  configure("{}");
  const { calls } = JSON.parse(
    await run({ action: "report", format: "detail" }),
  );
  assert.deepEqual(
    calls.map((c) => c.nartaTask ?? null),
    [null, "T-5", null, "T-6", "T-6", "T-123", "T-99", null],
  );
  assert.equal(calls[1].assignment, "part");
  assert.equal(calls[1].estimatedUSD, 3);
  assert.equal(calls[1].peak, "yes");
  assert.equal(calls[1].subscription, "Pro");
});

test("invalid settings stop prepare before DB/network but preserve usage", async (t) => {
  const { configure, run, root } = fixture(t);
  for (const text of [
    "plans: [",
    "maxAgeDays: 0",
    "plans: {p/m: {cost: [{input: -1, output: 1}]}}",
    'plans: {p/m: {peak: {timezone: UTC, start: "10:00", end: "11:00", days: [1], multiplier: 0}}}',
    "bindings: [{sessionID: c, from: 10, until: 10, nartaTask: T-1}]",
  ]) {
    configure(text);
    await assert.rejects(
      run({ action: "prepare", model: "p/m" }),
      /usage.yaml/,
    );
    await assert.rejects(
      run({ action: "append", rows: [] }, { strictConfig: true }),
      /usage.yaml/,
    );
  }
  assert.ok(!existsSync(join(root, "usage.sqlite3")));
  const warning = t.mock.method(console, "warn", () => {});
  await run({ action: "append", rows: [{ id: "a", at: 1, model: "p/m" }] });
  assert.match(warning.mock.calls[0].arguments[0], /usage.yaml.*until/);
  assert.equal(JSON.parse(await run({ action: "report" })).total.calls, 1);
});

test("never follow links in settings path, including dangling links", async (t) => {
  for (const directory of [true, false]) {
    const { root, localSettings, run } = fixture(t);
    if (!directory) mkdirSync(localSettings);
    symlinkSync(
      directory ? root : "missing",
      directory ? localSettings : join(localSettings, "usage.yaml"),
    );
    await assert.rejects(
      run({ action: "prepare", model: "p/m" }),
      /usage.yaml/,
    );
  }
});

test("early child exit during a large stdin write rejects without crashing the host", async (t) => {
  const { root, run } = fixture(t);
  symlinkSync("/bin/false", join(root, "python3"));
  const path = process.env.PATH;
  try {
    process.env.PATH = root;
    await assert.rejects(
      run({ action: "report", padding: "x".repeat(4 << 20) }),
      /EPIPE|ECONNRESET|Command failed/,
    );
  } finally {
    process.env.PATH = path;
  }
});
