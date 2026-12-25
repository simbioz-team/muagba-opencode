import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { resolveConfiguration } from "../../src/configuration/index.ts";
import { setupProjectConfiguration } from "../../src/configuration/setup.ts";
import {
  diagnose,
  identify,
  runningPackageRoot,
} from "../../src/diagnostics/index.ts";
import { previewUpdate } from "../../src/updates/index.ts";

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const write = (root, path, text) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const json = (root, path, value) => write(root, path, JSON.stringify(value));
const temporary = (t) => {
  const root = mkdtempSync(join(tmpdir(), "muagba-diagnostics-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
};
const testHome = mkdtempSync(join(tmpdir(), "muagba-diagnostics-home-"));
process.env.HOME = testHome;
process.env.XDG_CONFIG_HOME = join(testHome, ".config");
for (const name of Object.keys(process.env))
  if (
    /^OPENCODE_(CONFIG|DISABLE_PROJECT|DISABLE_MANAGED|MANAGED_CONFIG|TEST_HOME)/.test(
      name,
    )
  )
    delete process.env[name];
after(() => rmSync(testHome, { force: true, recursive: true }));
const repo = (root) => {
  mkdirSync(root, { recursive: true });
  git(root, "init", "-qb", "main");
  git(root, "config", "user.name", "MUAGBA test");
  git(root, "config", "user.email", "muagba@example.invalid");
};
const commit = (root, message) => {
  git(root, "add", ".");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
};
const result = (report, subsystem, check) =>
  report.results.find(
    (item) => item.subsystem === subsystem && item.check === check,
  );
const cli = (file, args) =>
  spawnSync(
    process.execPath,
    [fileURLToPath(new URL(file, import.meta.url)), ...args],
    {
      encoding: "utf8",
    },
  );

test("standalone diagnosis distinguishes empty, installed, and broken configuration without writing", async (t) => {
  const root = temporary(t);
  const empty = await diagnose(root);
  assert.ok(empty.version);
  assert.equal(
    result(empty, "configuration", "manifest").status,
    "not_applicable",
  );
  assert.equal(
    result(empty, "orchestration", "routing").status,
    "not_applicable",
  );
  assert.equal(existsSync(join(root, ".muagba")), false);

  setupProjectConfiguration(root);
  assert.equal(
    result(await diagnose(root), "configuration", "manifest").status,
    "ok",
  );
  write(root, ".muagba/config.yaml", "unknownOption: true\n");
  const broken = result(
    await diagnose(root, { subsystem: "configuration" }),
    "configuration",
    "config.yaml",
  );
  assert.equal(broken.status, "defect");
  assert.match(broken.file, /[.]muagba\/config[.]yaml$/);
  assert.match(broken.reason, /unknownOption/);
  assert.ok(broken.remedy);
  write(root, ".muagba/defaults/config.yaml", "{} # altered\n");
  const integrity = result(
    await diagnose(root, { subsystem: "configuration" }),
    "configuration",
    "manifest",
  );
  assert.equal(integrity.status, "defect");
  assert.match(integrity.reason, /defaults\/config[.]yaml/);
});

test("selected gate is read-only by default and records an opt-in run in the report", async (t) => {
  const root = temporary(t);
  repo(root);
  write(root, "README.md", "baseline test fixture");
  const base = commit(root, "baseline");
  write(
    root,
    ".opencode/check.sh",
    'test "$MUAGBA_GATE_EVENT" = SubagentStop || exit 4\nprintf "fixture..............Passed\\n"\n',
  );
  write(root, ".opencode/routing.json", "bad");
  commit(root, "control copy");
  const args = ["--project", root, "--subsystem", "checks"];
  const inspect = cli("../../src/diagnostics/cli.ts", args);
  assert.equal(inspect.status, 3, inspect.stderr);
  const passive = JSON.parse(inspect.stdout);
  assert.equal(result(passive, "checks", "execution").status, "unavailable");
  assert.ok(passive.results.every((entry) => entry.subsystem === "checks"));
  const activeArgs = [...args, "--run-checks-in-copy", "--check-base", base];
  const active = cli("../../src/diagnostics/cli.ts", activeArgs);
  assert.equal(active.status, 0, active.stderr);
  const execution = result(JSON.parse(active.stdout), "checks", "execution");
  assert.equal(execution.status, "ok");
  assert.equal(execution.details.code, 0);
  assert.equal(execution.details.revision, git(root, "rev-parse", "HEAD"));
  assert.equal(git(root, "status", "--porcelain"), "");

  write(root, ".opencode/check.sh", "exit 4\n");
  assert.equal(cli("../../src/diagnostics/cli.ts", activeArgs).status, 3);
  commit(root, "broken launcher");
  assert.equal(cli("../../src/diagnostics/cli.ts", activeArgs).status, 1);
});

test("configured access refusal, integration failure and absent runtime evidence are distinct", async (t) => {
  const root = temporary(t);
  repo(root);
  json(root, "opencode.jsonc", {
    plugins: [runningPackageRoot],
    mcp: { servers: { narta: {}, docsys: {}, optional: {} } },
  });
  json(root, ".opencode/permissions.json", {
    version: 2,
    allow: [],
    ask: [],
    deny: ["shell:git status *"],
  });
  commit(root, "synthetic policy");
  const identity = identify(root);
  const denied = await diagnose(root, {
    subsystem: "permissions",
    evidence: {
      identity,
      permissionCases: [
        { tool: "shell", command: "git status --short", expected: "deny" },
      ],
    },
  });
  assert.equal(result(denied, "permissions", "project-policy").status, "ok");
  assert.equal(
    result(denied, "permissions", "control-1").details.decision,
    "deny",
  );
  assert.equal(
    result(denied, "permissions", "control-1-runtime").status,
    "unavailable",
  );
  const unexpected = await diagnose(root, {
    subsystem: "permissions",
    evidence: {
      identity,
      permissionCases: [
        {
          tool: "shell",
          command: "git status --short",
          expected: "allow",
          observed: "deny",
        },
      ],
    },
  });
  assert.equal(
    result(unexpected, "permissions", "control-1-runtime").status,
    "denied",
  );
  const integrations = await diagnose(root, {
    subsystem: "integrations",
    evidence: {
      identity,
      integrations: {
        narta: "needs_auth",
        docsys: "failed",
        optional: "disabled",
      },
    },
  });
  assert.equal(result(integrations, "integrations", "narta").status, "denied");
  assert.equal(result(integrations, "integrations", "docsys").status, "defect");
  assert.equal(
    result(integrations, "integrations", "optional").status,
    "not_applicable",
  );
  const unknown = await diagnose(root, { subsystem: "integrations" });
  assert.equal(
    result(unknown, "integrations", "connections").status,
    "unavailable",
  );
});

const effective = (permissions) => ({
  permissions,
  costs: { budget: 10 },
  checks: { required: ["lint"] },
});

test("preflight compares effective settings, not masked defaults, and never modifies either copy", (t) => {
  const parent = temporary(t);
  const before = join(parent, "before");
  const after = join(parent, "after");
  const baseline = join(parent, "baseline-package");
  json(baseline, "package.json", {
    name: "muagba-opencode",
    version: "0.6.1",
    files: ["src"],
  });
  write(baseline, "src/server.ts", "// old package fixture");
  repo(before);
  write(before, ".gitignore", ".muagba/local/\n");
  json(before, "opencode.jsonc", { plugins: [baseline] });
  write(before, ".muagba/local/test-data", "synthetic");
  commit(before, "baseline settings");
  cpSync(before, after, { recursive: true });
  json(after, "opencode.jsonc", { plugins: [runningPackageRoot] });
  commit(after, "prepared candidate");
  const snapshot = (root, packageRoot, effect, layer) => ({
    root,
    identity: identify(root, { packageRoot }),
    effective: effective({ shell: { effect } }),
    sources: { "/permissions/shell/effect": layer },
  });
  const old = snapshot(before, baseline, "ask", "project");
  const current = snapshot(after, runningPackageRoot, "deny", "local");
  const report = previewUpdate(old, current);
  assert.equal(report.before.revision, git(before, "rev-parse", "HEAD"));
  assert.equal(report.before.dataOutsideGit, "review_required");
  assert.equal(report.requiresOwnerApproval, true);
  assert.deepEqual(report.changes, [
    {
      path: "/permissions/shell/effect",
      before: "ask",
      after: "deny",
      beforeSource: "project",
      afterSource: "local",
    },
  ]);
  assert.deepEqual(
    previewUpdate(old, snapshot(after, runningPackageRoot, "ask", "local"))
      .changes,
    [],
  );
  const config = (defaultBudget, override) =>
    resolveConfiguration(
      { type: "object", properties: { costs: { type: "object" } } },
      { file: "defaults.yaml", values: { costs: { budget: defaultBudget } } },
      { file: "project.yaml", values: { costs: { budget: override } } },
    );
  const costSnapshot = (state, resolved) => ({
    ...state,
    effective: { ...state.effective, ...resolved.value },
    sources: { ...state.sources, ...resolved.sources },
  });
  const beforeCosts = costSnapshot(old, config(8, 10));
  const sameCosts = costSnapshot(
    { ...current, effective: old.effective },
    config(12, 10),
  );
  const newCosts = costSnapshot(sameCosts, config(12, 11));
  assert.deepEqual(previewUpdate(beforeCosts, sameCosts).changes, []);
  assert.deepEqual(previewUpdate(beforeCosts, newCosts).changes, [
    {
      path: "/costs/budget",
      before: 10,
      after: 11,
      beforeSource: "project.yaml",
      afterSource: "project.yaml",
    },
  ]);
  assert.deepEqual(
    previewUpdate({ ...old, effective: {} }, current).missingEvidence,
    ["before:permissions", "before:costs", "before:checks"],
  );
  assert.equal(git(before, "status", "--porcelain"), "");
  assert.equal(git(after, "status", "--porcelain"), "");
  assert.equal(
    readFileSync(join(before, ".muagba/local/test-data"), "utf8"),
    "synthetic",
  );
  assert.throws(
    () => previewUpdate(old, { ...current, root: before }),
    /separate/,
  );
  write(before, "opencode.jsonc", "modified baseline");
  assert.ok(
    previewUpdate(old, current).missingEvidence.includes("before:uncommitted"),
  );
});

test("legacy gate shadowing is detected and linked worktrees are never used as execution directories", async (t) => {
  const root = temporary(t);
  const main = join(root, "main");
  const linked = join(root, "linked");
  repo(main);
  write(main, "README.md", "baseline test fixture");
  const checkBase = commit(main, "baseline");
  write(
    main,
    ".claude/check.sh",
    'printf ran > marker\nprintf "fixture..............Passed\\n"\n',
  );
  commit(main, "control copy");
  git(main, "worktree", "add", "-qb", "feature/test", linked);
  const copy = await diagnose(linked, {
    subsystem: "checks",
    runChecksInCopy: true,
    checkBase,
  });
  assert.equal(result(copy, "checks", "execution").status, "ok");
  assert.equal(existsSync(join(linked, "marker")), false);
  mkdirSync(join(main, ".opencode"));
  const shadowed = await diagnose(main, { subsystem: "checks" });
  assert.equal(result(shadowed, "checks", "launcher").status, "defect");
});

test("rollback reverts the update commit, keeps later product changes and restores synthetic external data", async (t) => {
  const root = temporary(t);
  repo(root);
  setupProjectConfiguration(root);
  write(root, ".gitignore", ".muagba/local/\n");
  write(root, "opencode.jsonc", '{"plugins":["muagba@0.6.1"]}\n');
  write(root, ".muagba/local/test-data", "baseline");
  const original = commit(root, "pre-update");
  const backup = readFileSync(join(root, ".muagba/local/test-data"), "utf8");
  const oldReport = await diagnose(root, { subsystem: "configuration" });
  write(root, "opencode.jsonc", '{"plugins":["candidate"]}\n');
  write(root, ".muagba/local/test-data", "changed layout");
  const update = commit(root, "MUAGBA update only");
  write(root, "product.txt", "later product work");
  const later = commit(root, "later unrelated change");
  assert.equal(
    (await diagnose(root, { subsystem: "configuration" })).status,
    "ok",
  );
  git(root, "revert", "--no-edit", update);
  write(root, ".muagba/local/test-data", backup);
  assert.equal(git(root, "merge-base", "--is-ancestor", later, "HEAD"), "");
  assert.equal(
    git(root, "diff", original, "--", "opencode.jsonc", ".muagba"),
    "",
  );
  assert.equal(
    readFileSync(join(root, "product.txt"), "utf8"),
    "later product work",
  );
  assert.equal(
    readFileSync(join(root, ".muagba/local/test-data"), "utf8"),
    "baseline",
  );
  assert.deepEqual(
    (await diagnose(root, { subsystem: "configuration" })).results,
    oldReport.results,
  );
});
