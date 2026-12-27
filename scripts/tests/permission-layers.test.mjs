import assert from "node:assert/strict";
import {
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
import { loadLayers } from "../../src/permissions/layers.ts";

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "muagba-layers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name) => join(root, ".muagba", name);
  function write(name, text) {
    const file = path(name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const layer = (name, body) => write(`${name}.yaml`, `version: 1\n${body}\n`);
  return { root, path, write, layer };
}

test("only project base enables layers; unmatched operations ask", (t) => {
  const { root, layer } = project(t);
  layer("defaults/permissions/base", "allow: [{read: '*'}]");
  assert.equal(loadLayers(root, "day"), undefined);
  layer("permissions/base", "");
  const { decide } = loadLayers(root, "day");
  assert.equal(decide("read", "a").effect, "allow");
  assert.deepEqual(decide("edit", "b"), {
    effect: "ask",
    source: "default",
    trace: [],
  });
});

test("delivery, project, connection, role and selected mode form a single ordered snapshot", (t) => {
  const { root, layer } = project(t);
  const names = [
    "defaults/permissions/base",
    "defaults/permissions/roles/reviewer",
    "defaults/permissions/night",
    "permissions/base",
    "permissions/roles/reviewer",
    "permissions/night",
  ];
  names.forEach((name, i) =>
    layer(name, `${i % 2 ? "allow" : "deny"}: [{tool: 'narta_*'}]`),
  );
  const connection = { effect: "ask", source: "mcp" };
  const day = loadLayers(root, "day");
  const night = loadLayers(root, "night");
  layer("permissions/night", "deny: [{tool: '*'}]");
  const result = night.decide("narta_list", "secret", "reviewer", connection);
  const sources = names.map((name) => `.muagba/${name}.yaml`);
  sources.splice(4, 0, "mcp");
  assert.deepEqual(
    result.trace.map((rule) => rule.source),
    sources,
  );
  assert.equal(result.effect, "allow");
  assert.equal(result.source, ".muagba/permissions/night.yaml");
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal(
    day.decide("tool", "narta_list", "reviewer", connection).effect,
    "deny",
  );
  assert.equal(
    day.decide("tool", "narta_list", "other", connection).effect,
    "ask",
  );
  assert.equal(day.decide("read", "narta_list", "reviewer").effect, "ask");
});

test("normalization orders groups and moves explicit effects without rewriting user files", (t) => {
  const { root, path, layer } = project(t);
  layer(
    "permissions/base",
    `deny: [{shell: 'git *', effect: allow}]
ask: [{shell: 'git status *'}]
allow: [{read: '*'}, {shell: 'git status *', effect: deny}]`,
  );
  const file = path("permissions/base.yaml");
  const before = readFileSync(file, "utf8");
  const { decide } = loadLayers(root, "day");
  const result = decide("shell", "git status");
  assert.deepEqual(
    result.trace.map((rule) => rule.effect),
    ["allow", "ask", "deny"],
  );
  assert.equal(result.trace.at(-1).group, "allow");
  assert.equal(result.trace.at(-1).position, 2);
  assert.equal(result.effect, "deny");
  assert.equal(decide("shell", "git status -s").effect, "deny");
  assert.equal(decide("shell", "git statusx").effect, "allow");
  assert.equal(readFileSync(file, "utf8"), before);
});

test("the personal file has the final match, including after deny", (t) => {
  const { root, layer } = project(t);
  layer(
    "permissions/base",
    "allow: [{read: '*'}]\nask: [{edit: '*'}]\ndeny: [{shell: '*'}]",
  );
  layer(
    "local/permissions",
    "allow: [{'*': '*'}]\nask: [{shell: '*'}]\ndeny: [{read: '.env'}]",
  );
  const { decide } = loadLayers(root, "night");
  assert.equal(decide("edit", "file").effect, "allow");
  assert.equal(decide("read", ".env").effect, "deny");
  assert.equal(decide("read", "xenv").effect, "allow");
  assert.equal(decide("shell", "git").effect, "ask");
  assert.equal(decide("shell", "git").source, ".muagba/local/permissions.yaml");
});

test("every pair of file levels uses the later match regardless of effect", (t) => {
  const { root, layer } = project(t);
  const files = [
    "defaults/permissions/base",
    "permissions/base",
    null, // resolved connection profile
    "permissions/roles/build",
    "permissions/day",
    "local/permissions",
  ];
  const effects = ["allow", "ask", "deny"];
  const cases = [];
  const rules = files.map(() => ({ allow: [], ask: [], deny: [] }));
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      for (const first of effects) {
        for (const last of effects) {
          const resource = `sample-${cases.length}`;
          rules[i][first].push({ read: resource });
          rules[j][last].push({ read: resource });
          const connection = i === 2 ? first : j === 2 ? last : undefined;
          cases.push({ resource, connection, last, j });
        }
      }
    }
  }
  files.forEach((name, i) => {
    if (name)
      layer(
        name,
        effects.map((e) => `${e}: ${JSON.stringify(rules[i][e])}`).join("\n"),
      );
  });
  const { decide } = loadLayers(root, "day");
  for (const { resource, connection, last, j } of cases) {
    const result = decide(
      "read",
      resource,
      "build",
      connection && {
        effect: connection,
        source: "mcp",
      },
    );
    assert.equal(result.effect, last, resource);
    assert.equal(result.source, j === 2 ? "mcp" : `.muagba/${files[j]}.yaml`);
    assert.equal(result.trace.length, 2);
  }
  assert.equal(cases.length, 135);
});

test("old launch rules keep literal ? and deny precedence; mixed formats fail", (t) => {
  const { root, layer } = project(t);
  layer("permissions/base", "allow: [{shell: '*'}]");
  const rules = `rules:
  - {action: shell, resource: 'cmd ?', effect: deny}
  - {action: shell, resource: 'cmd *', effect: ask}`;
  layer("permissions/night", rules);
  const { decide } = loadLayers(root, "night");
  assert.equal(decide("shell", "cmd ?").effect, "deny");
  assert.equal(decide("shell", "cmd x").effect, "ask");
  assert.equal(decide("shell", "cmd").effect, "allow");
  layer("permissions/night", `${rules}\nallow: []`);
  assert.throws(() => loadLayers(root, "night"), /night.yaml/);
  assert.equal(
    loadLayers(root, "day").decide("shell", "cmd ?").effect,
    "allow",
  );
});

test("invalid or ambiguous layers fail with a file name", (t) => {
  const { root, write, layer } = project(t);
  for (const text of [
    "",
    "version: 2",
    "version: 1\nunknown: []",
    "version: 1\nallow: [",
    "version: 1\nallow: []\nallow: []",
    "version: 1\nallow: [{shell: x, read: y}]",
    "version: 1\ndeny: [{effect: allow}]",
    "version: 1\nask: [{shell: ' '}]",
    "version: 1\ndeny: [{read: 2}]",
    "version: 1\nallow: [{shell: x, effect: maybe}]",
  ]) {
    write("permissions/base.yaml", text);
    assert.throws(() => loadLayers(root, "day"), /base.yaml/, text);
  }
  layer("permissions/base", "");
  layer("permissions/roles/reviewer", "deny: [bad]");
  assert.throws(() => loadLayers(root, "day"), /reviewer.yaml: \/deny\/0/);
});

test("reject links in policy files and directories, including broken links", (t) => {
  for (const name of [
    "permissions/base.yaml",
    "permissions/roles",
    "defaults",
    "local/permissions.yaml",
  ]) {
    const { root, path, layer } = project(t);
    if (name !== "permissions/base.yaml") layer("permissions/base", "");
    mkdirSync(dirname(path(name)), { recursive: true });
    layer("target", "allow: [{shell: '*'}]");
    symlinkSync(
      path(name.endsWith(".yaml") ? "target.yaml" : "missing"),
      path(name),
    );
    assert.throws(() => loadLayers(root, "day"), /символических ссылок/);
  }
});
