import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadLayers } from "../../src/permissions/layers.ts";
import { readPermissionRules } from "../../src/permissions-config.ts";
import { projectEffect } from "../../src/project-permissions.ts";

const cli = fileURLToPath(
  new URL("../permission-migrate.mjs", import.meta.url),
);
const policy = {
  version: 2,
  allow: ["git status *", "read:*"],
  ask: ["question"],
  deny: ["git *", "shell:rm *"],
};
const rule = { action: "shell", resource: "git status *", effect: "allow" };
const manual = `// [\r\n{"agents":{"x":{"permissions":[]}}, "permissions":[ /* manual */ ${JSON.stringify(rule)},\r\n{"action":"shell","resource":"*","effect":"deny"} // last\r\n],}`;
const base = ".muagba/permissions/base.yaml";
const config = "opencode.jsonc";
const source = ".opencode/permissions.json";
const apply = ["--apply", "--confirm"];
const rollback = ["--rollback", "--confirm"];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "permission-migrate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(name, text) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  put(source, JSON.stringify(policy));
  put(config, manual);
  function run(args = [], status = 0) {
    const result = spawnSync(process.execPath, [cli, root, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result.stdout + result.stderr;
  }
  return {
    root,
    put,
    run,
    get: (name) => readFileSync(join(root, name), "utf8"),
  };
}

test("dry-run and missing confirmations never write", (t) => {
  const { root, run, get } = fixture(t);
  assert.equal(JSON.parse(run()).mode, "dry-run");
  run(["--apply"], 1);
  run(["--dry-run", ...apply], 1);
  assert.equal(existsSync(join(root, ".muagba")), false);
  assert.equal(get(config), manual);
});

test("V2 project decisions agree in both modes; manual rules remain last; rollback is byte-exact", (t) => {
  const { root, put, get, run } = fixture(t);
  put(".opencode/protected_path.json", '["locked"]');
  put(".opencode/permissions.local.json", "private");
  run(apply);
  const yaml = parse(get(base));
  assert.equal(yaml.version, 1);
  assert.deepEqual(yaml.ask[0], { tool: "question" });
  assert.deepEqual(yaml.allow[1], { read: "*" });
  for (const mode of ["day", "night"]) {
    const layers = loadLayers(root, mode);
    for (const [action, cmd] of [
      ["read"],
      ["question"],
      ["glob"],
      ["git"],
      ...[
        "git status",
        "git diff",
        "git",
        "rm file",
        "shell:rm file",
        "read:abc",
        "question",
        "unknown",
      ].map((cmd) => ["shell", cmd]),
    ]) {
      assert.equal(
        layers.decide(action, cmd ?? "*", "reviewer").effect,
        projectEffect(policy, action, cmd),
        `${mode}: ${action} ${cmd}`,
      );
    }
  }
  assert.deepEqual(readPermissionRules(get(config)), [
    rule,
    ...readPermissionRules(manual),
  ]);
  assert.ok(get(config).includes("/* manual */"));
  assert.ok(get(config).includes("// last\r\n"));
  run(apply, 1);
  run(["--rollback"], 1);
  put(".opencode/permissions.local.json", "revoked");
  run(rollback);
  assert.equal(get(config), manual);
  assert.equal(get(source), JSON.stringify(policy));
  assert.equal(get(".opencode/protected_path.json"), '["locked"]');
  assert.equal(get(".opencode/permissions.local.json"), "revoked");
  assert.equal(existsSync(join(root, base)), false);
});

test("no new native grant without an equivalent existing rule", (t) => {
  const { put, get, run } = fixture(t);
  put(config, '{"permissions":[]}');
  run(apply);
  assert.equal(get(config), '{"permissions":[]}');
  put(base, get(base) + "# user edit\n");
  run(rollback, 1);
  assert.match(get(base), /user edit/);
});

test("rollback rejects changed JSONC before removing YAML", (t) => {
  const { put, get, run } = fixture(t);
  run(apply);
  put(config, get(config) + "\n// manual change");
  run(rollback, 1);
  assert.match(get(config), /manual change/);
  assert.equal(parse(get(base)).version, 1);
});

test("role grants, ambiguous patterns, MCP names, duplicate keys and unknown settings block the whole migration", (t) => {
  const { root, put, get, run } = fixture(t);
  for (const value of [
    { version: 1, profiles: [{ roles: ["build"], tools: ["private_tool"] }] },
    { ...policy, profiles: [{ roles: ["build"], tools: ["private_tool"] }] },
    { ...policy, allow: ["git *", "private?"] },
    { ...policy, allow: ["narta_private"] },
    { ...policy, extra: "private" },
    '{"version":2,"allow":[],"ask":[],"deny":["private"],"deny":[]}',
  ]) {
    put(source, typeof value === "string" ? value : JSON.stringify(value));
    assert.doesNotMatch(run(apply, 1), /private/);
    assert.equal(get(config), manual);
    assert.equal(existsSync(join(root, base)), false);
  }
});

test("other active layers and symlinked target directories block writes", (t) => {
  const { root, run, put, get } = fixture(t);
  put(".muagba/permissions/night.yaml", "version: 1");
  run(apply, 1);
  rmSync(join(root, ".muagba/permissions/night.yaml"));
  symlinkSync(join(root, ".opencode"), join(root, ".muagba/local"));
  run(apply, 1);
  assert.equal(get(config), manual);
  assert.equal(existsSync(join(root, base)), false);
});
