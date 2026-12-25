import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { test } from "node:test";
import {
  diagnose,
  identify,
  runningPackageRoot,
} from "../../src/diagnostics/index.ts";
import { previewUpdate } from "../../src/updates/index.ts";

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
  assert.equal(
    (
      await run(root, {
        identity: {
          ...identity,
          package: { ...identity.package, digest: "wrong" },
        },
        integrations: { localTest: "connected" },
      })
    ).status,
    "unavailable",
  );
  write(root, ".muagba/local/config.yaml", "value: test-token-never-print\n");
  assert.equal(identify(root).dirty, false);
  assert.notEqual(identify(root).settingsDigest, identity.settingsDigest);
  assert.ok(!JSON.stringify(identify(root)).includes("test-token-never-print"));
  assert.equal(
    (await run(root, { identity, integrations: { localTest: "connected" } }))
      .status,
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
