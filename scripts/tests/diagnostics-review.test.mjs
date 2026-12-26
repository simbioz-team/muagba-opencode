import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { diagnosticPackageFixture } from "./diagnostics-fixture.mjs";

const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const write = (root, name, text) => {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const json = (root, name, data) => write(root, name, JSON.stringify(data));
const commit = (root) => {
  git(root, "add", ".");
  git(
    root,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
};
const init = (root, plugins = [runningPackageRoot]) => {
  mkdirSync(root, { recursive: true });
  git(root, "init", "-qb", "main");
  json(root, "opencode.jsonc", { plugins });
  commit(root);
};
const temporary = (t) => {
  const path = mkdtempSync(join(tmpdir(), "muagba-review-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
};
const testHome = mkdtempSync(join(tmpdir(), "muagba-review-home-"));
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
const {
  diagnostics: { diagnose, identify, runningPackageRoot },
  updates: { previewUpdate },
} = await diagnosticPackageFixture(testHome);

test("identify binds default HOME, XDG and supported overlays without publishing the values", (t) => {
  const tmp = temporary(t);
  const root = join(tmp, "project");
  init(root);
  const home = join(tmp, "home");
  const xdg = join(tmp, "xdg");
  const cli = join(runningPackageRoot, "src/diagnostics/cli.ts");
  const capture = (extra = {}) =>
    spawnSync(process.execPath, [cli, "--project", root, "--identify"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, ...extra },
    });
  const homeConfig = write(
    home,
    ".config/opencode/opencode.jsonc",
    '{"mcp":{"servers":{"fromHome":{}}},"secret":"fixture-not-for-output"}',
  );
  const result = capture();
  assert.equal(result.status, 0, result.stderr);
  const first = JSON.parse(result.stdout);
  assert.deepEqual(first.mcp, ["fromHome"]);
  assert.ok(!result.stdout.includes("fixture-not-for-output"));
  writeFileSync(
    homeConfig,
    '{"mcp":{"servers":{"fromHome":{}}},"secret":"changed-fixture"}',
  );
  assert.notEqual(
    JSON.parse(capture().stdout).settingsDigest,
    first.settingsDigest,
  );

  json(xdg, "opencode/opencode.json", { mcp: { servers: { fromXdg: {} } } });
  const direct = json(tmp, "explicit.json", {
    mcp: { servers: { fromFile: {} } },
  });
  const overlay = capture({
    XDG_CONFIG_HOME: xdg,
    OPENCODE_CONFIG: direct,
    OPENCODE_CONFIG_CONTENT:
      '{"mcp":{"servers":{"fromInline":{}}},"secret":"inline-never-print"}',
  });
  assert.equal(overlay.status, 0, overlay.stderr);
  assert.deepEqual(JSON.parse(overlay.stdout).mcp, [
    "fromFile",
    "fromInline",
    "fromXdg",
  ]);
  assert.ok(!overlay.stdout.includes("inline-never-print"));
  const configDir = join(tmp, "replacement");
  json(configDir, "opencode.jsonc", {
    mcp: { servers: { replacementOnly: {} } },
  });
  const replacement = capture({
    XDG_CONFIG_HOME: xdg,
    OPENCODE_CONFIG_DIR: configDir,
  });
  assert.equal(replacement.status, 0, replacement.stderr);
  assert.deepEqual(JSON.parse(replacement.stdout).mcp, ["replacementOnly"]);
  const uncertain = capture({ OPENCODE_CONFIG: "relative-unbound.json" });
  assert.equal(uncertain.status, 3);
  assert.equal(JSON.parse(uncertain.stdout).status, "unavailable");
});

test("explicit check base includes earlier failed changes and refuses missing or unverifiable scope", async (t) => {
  const root = temporary(t);
  init(root);
  write(root, "source.txt", "good\n");
  write(
    root,
    ".opencode/check.sh",
    [
      'if ! grep -Fxq source.txt "$MUAGBA_GATE_CHANGED"; then printf "==> lint\\nfixture........(no files to check)Skipped\\n"; exit 0; fi',
      "grep -Fxq good source.txt || exit 4",
      "printf 'verify source....................................Passed\\n'",
    ].join("\n") + "\n",
  );
  commit(root);
  const base = git(root, "rev-parse", "HEAD");
  write(root, "source.txt", "broken\n");
  commit(root);
  const early = git(root, "rev-parse", "HEAD");
  write(root, "README.md", "unrelated");
  commit(root);
  const run = async (checkBase) =>
    (
      await diagnose(root, {
        subsystem: "checks",
        runChecksInCopy: true,
        checkBase,
      })
    ).results.find((entry) => entry.check === "execution");
  assert.equal((await run()).status, "unavailable");
  assert.equal((await run("HEAD^")).status, "unavailable");
  assert.equal((await run(early)).status, "unavailable");
  const failed = await run(base);
  assert.equal(failed.status, "defect");
  assert.equal(failed.details.changedFiles, 2);
  assert.equal(failed.details.base, base);
});

test("a successful exit cannot hide tracked-byte or index mutations in the copy", async (t) => {
  const root = temporary(t);
  init(root);
  const base = git(root, "rev-parse", "HEAD");
  write(root, "source.txt", "okay");
  write(
    root,
    ".opencode/check.sh",
    "printf 'verify....................................Passed\\n'\nprintf 'oops' > source.txt\n",
  );
  commit(root);
  const run = async () =>
    (
      await diagnose(root, {
        subsystem: "checks",
        runChecksInCopy: true,
        checkBase: base,
      })
    ).results.find((entry) => entry.check === "execution");
  const files = await run();
  assert.equal(files.status, "unavailable");
  assert.equal(files.details.statePreserved, false);
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "okay");

  write(
    root,
    ".opencode/check.sh",
    "git update-index --assume-unchanged source.txt\nprintf 'verify....................................Passed\\n'\n",
  );
  commit(root);
  const index = await run();
  assert.equal(index.status, "unavailable");
  assert.equal(index.details.statePreserved, false);
  assert.match(git(root, "ls-files", "-v", "source.txt"), /^H /);
});

test("unittest summaries only attest a run with at least one passing test", async (t) => {
  const root = temporary(t);
  init(root);
  const checkBase = git(root, "rev-parse", "HEAD");
  write(root, ".opencode/check.sh", "exec python3 fixture.py\n");
  const fixture = [
    "import unittest",
    "class Tests(unittest.TestCase):",
    '    @unittest.skip("fixture")',
    "    def test_skipped(self):",
    "        pass",
  ];
  const writeTests = (extra = []) =>
    write(
      root,
      "fixture.py",
      [...fixture, ...extra, "unittest.main()", ""].join("\n"),
    );
  const run = async () =>
    (
      await diagnose(root, {
        subsystem: "checks",
        runChecksInCopy: true,
        checkBase,
      })
    ).results.find((entry) => entry.check === "execution");

  writeTests();
  commit(root);
  const skipped = await run();
  assert.equal(skipped.status, "unavailable");
  assert.equal(skipped.details.code, 0);
  assert.equal(skipped.details.statePreserved, true);

  writeTests(["    def test_passes(self):", "        self.assertEqual(1, 1)"]);
  commit(root);
  assert.equal((await run()).status, "ok");

  write(
    root,
    ".opencode/check.sh",
    "printf 'Ran 2 tests in 0.000s\\n\\nOK (unknown=2)\\n'\n",
  );
  commit(root);
  assert.equal((await run()).status, "unavailable");
});

test("verbose unittest proves a passed method even when skipped subtests exhaust the aggregate", async (t) => {
  const root = temporary(t);
  init(root);
  const checkBase = git(root, "rev-parse", "HEAD");
  write(
    root,
    "fixture.py",
    [
      "import unittest",
      "class Tests(unittest.TestCase):",
      "    def test_pass(self):",
      "        self.assertTrue(True)",
      "    def test_subtests(self):",
      "        for case in range(2):",
      "            with self.subTest(case=case):",
      '                self.skipTest("fixture")',
      "unittest.main()",
      "",
    ].join("\n"),
  );
  const observed = spawnSync("python3", ["fixture.py", "-v"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(observed.status, 0, observed.stderr);
  assert.match(
    observed.stderr,
    /^test_pass \(__main__\.Tests\.test_pass\) \.\.\. ok$/m,
  );
  assert.match(
    observed.stderr,
    /^Ran 2 tests in [\d.]+s\r?\n\r?\nOK \(skipped=2\)$/m,
  );

  const run = async (launcher) => {
    write(root, ".opencode/check.sh", launcher);
    commit(root);
    return (
      await diagnose(root, {
        subsystem: "checks",
        runChecksInCopy: true,
        checkBase,
      })
    ).results.find((entry) => entry.check === "execution").status;
  };
  assert.equal(await run("exec python3 fixture.py -v\n"), "ok");
  assert.equal(await run("exec python3 fixture.py\n"), "unavailable");
  assert.equal(
    await run("exec python3 fixture.py -v Tests.test_subtests\n"),
    "unavailable",
  );
  assert.equal(
    await run(
      "printf 'test_pass (__main__.Tests.test_pass) ... ok\\nRan 0 tests in 0.000s\\n\\nOK\\nRan 2 tests in 0.000s\\n\\nOK (skipped=2)\\n'\n",
    ),
    "unavailable",
  );
});

test("a failing exit after mutating the clone cannot be attributed to its original revision", async (t) => {
  const root = temporary(t);
  init(root);
  write(root, "source.txt", "original");
  commit(root);
  const checkBase = git(root, "rev-parse", "HEAD");
  write(root, ".opencode/check.sh", "printf changed > source.txt\nexit 4\n");
  commit(root);
  const report = await diagnose(root, {
    subsystem: "checks",
    runChecksInCopy: true,
    checkBase,
  });
  const execution = report.results.find((entry) => entry.check === "execution");
  assert.equal(execution.details.statePreserved, false);
  assert.equal(execution.details.code, 4);
  assert.equal(execution.status, "unavailable");
  assert.match(execution.reason, /не сохранено исходное состояние/);
  assert.equal(readFileSync(join(root, "source.txt"), "utf8"), "original");
});

test("runtime evidence cannot cross checkouts, package bytes or changed local settings", async (t) => {
  const temp = temporary(t);
  const root = join(temp, "project");
  const sibling = join(temp, "sibling");
  init(root);
  json(root, "opencode.jsonc", {
    plugins: [runningPackageRoot],
    mcp: { servers: { localTest: { type: "local", command: ["false"] } } },
  });
  write(root, ".gitignore", ".muagba/local/\n");
  commit(root);
  git(temp, "clone", "-q", "--no-local", root, sibling);
  const run = (root, evidence) =>
    diagnose(root, { subsystem: "integrations", evidence });
  const identity = identify(root);
  assert.equal(
    (await run(root, { identity, integrations: {} })).status,
    "unavailable",
  );
  assert.equal(
    (await run(root, { identity, integrations: { localTest: "connected" } }))
      .status,
    "ok",
  );
  assert.equal(
    (await run(sibling, { identity, integrations: { localTest: "connected" } }))
      .status,
    "unavailable",
  );
  const marker = write(
    runningPackageRoot,
    "src/fixture-build.txt",
    "changed package bytes",
  );
  t.after(() => rmSync(marker));
  const updatedPackage = identify(root);
  assert.notEqual(updatedPackage.package.digest, identity.package.digest);
  assert.equal(updatedPackage.settingsDigest, identity.settingsDigest);
  assert.equal(
    (await run(root, { identity, integrations: { localTest: "connected" } }))
      .status,
    "unavailable",
  );
  assert.equal(
    (
      await run(root, {
        identity: updatedPackage,
        integrations: { localTest: "connected" },
      })
    ).status,
    "ok",
  );
  write(root, ".muagba/local/config.yaml", "value: test-token-never-print\n");
  assert.equal(identify(root).dirty, false);
  assert.notEqual(identify(root).settingsDigest, updatedPackage.settingsDigest);
  assert.ok(!JSON.stringify(identify(root)).includes("test-token-never-print"));
  assert.equal(
    (
      await run(root, {
        identity: updatedPackage,
        integrations: { localTest: "connected" },
      })
    ).status,
    "unavailable",
  );
  const fresh = identify(root);
  assert.equal(
    (
      await run(root, {
        identity: fresh,
        integrations: { anotherServer: "connected" },
      })
    ).status,
    "unavailable",
  );
  assert.equal(
    (
      await run(root, {
        identity: fresh,
        integrations: { localTest: "connected" },
      })
    ).status,
    "ok",
  );
});

test("an observed OpenCode refusal is reported without a MUAGBA project policy", async (t) => {
  const root = temporary(t);
  init(root);
  const report = await diagnose(root, {
    subsystem: "permissions",
    evidence: {
      identity: identify(root),
      permissionCases: [{ tool: "read", expected: "allow", observed: "deny" }],
    },
  });
  assert.equal(report.status, "denied");
  assert.equal(
    report.results.find((entry) => entry.check === "control-1-runtime").status,
    "denied",
  );
});

test("preflight requires package and checkout identity, committed snapshots and a manifest", (t) => {
  const root = temporary(t);
  const old = join(root, "old-package");
  json(old, "package.json", {
    name: "muagba-opencode",
    version: "0.6.1",
    files: ["src"],
  });
  write(old, "src/server.ts", "// baseline fixture");
  const before = join(root, "before");
  const after = join(root, "after");
  init(before, [old]);
  git(root, "clone", "-q", "--no-local", before, after);
  json(after, "opencode.jsonc", { plugins: [runningPackageRoot] });
  commit(after);
  const snapshot = (root, pkg) => ({
    root,
    identity: identify(root, { packageRoot: pkg }),
    effective: { permissions: {}, costs: {}, checks: {} },
  });
  const baseline = snapshot(before, old);
  const proposal = snapshot(after, runningPackageRoot);
  assert.equal(previewUpdate(baseline, proposal).readyForOwnerReview, true);
  assert.equal(
    previewUpdate({ ...baseline, version: "invented" }, proposal)
      .readyForOwnerReview,
    false,
  );
  write(after, "changed", "uncommitted");
  assert.equal(
    previewUpdate(baseline, snapshot(after, runningPackageRoot))
      .readyForOwnerReview,
    false,
  );
  rmSync(join(after, "changed"));
  write(after, ".muagba/config.yaml", "{}");
  commit(after);
  assert.equal(
    previewUpdate(baseline, snapshot(after, runningPackageRoot))
      .readyForOwnerReview,
    false,
  );
  write(old, "src/server.ts", "// package changed");
  assert.equal(previewUpdate(baseline, proposal).readyForOwnerReview, false);
});

test("passive checks do not refresh the original index; active checks run elsewhere and distinguish skips", async (t) => {
  const root = temporary(t);
  init(root);
  const checkBase = git(root, "rev-parse", "HEAD");
  const marker = join(root, "profile-ran");
  write(
    root,
    ".opencode/check.sh",
    `test "$PWD" != ${JSON.stringify(root)} || exit 7\nprintf ran > profile-ran\nprintf 'check.sh: изменений нет\\n'\n`,
  );
  commit(root);
  const index = join(root, ".git/index");
  utimesSync(join(root, "opencode.jsonc"), 2, 2);
  const bytes = readFileSync(index);
  const mtime = statSync(index).mtimeMs;
  await diagnose(root, { subsystem: "checks" });
  assert.deepEqual(readFileSync(index), bytes);
  assert.equal(statSync(index).mtimeMs, mtime);
  const active = await diagnose(root, {
    subsystem: "checks",
    runChecksInCopy: true,
    checkBase,
  });
  assert.equal(
    active.results.find((entry) => entry.check === "execution").status,
    "unavailable",
  );
  assert.match(
    active.results.find((entry) => entry.check === "execution").reason,
    /пропущен/,
  );
  assert.throws(() => statSync(marker), { code: "ENOENT" });
  assert.deepEqual(readFileSync(index), bytes);
});
