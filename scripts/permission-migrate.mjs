#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { parse, stringify } from "yaml";
import { validateConfiguration } from "../src/configuration/index.ts";
import schema from "../src/permissions/layers.schema.json" with { type: "json" };
import {
  readIntegrationPermissionLayers,
  readPermissionRules,
} from "../src/permissions-config.ts";
import { projectRoot } from "../src/permissions.ts";
import {
  parseProjectPermissions,
  permissionsFile,
} from "../src/project-permissions.ts";

const base = ".muagba/permissions/base.yaml";
const config = "opencode.jsonc";
const receipt = ".muagba/local/permission-migration.json";
const marker = "// muagba:permission-migration-v1";
const groups = ["allow", "ask", "deny"];
const usage =
  "node scripts/permission-migrate.mjs PROJECT [--dry-run | --apply --confirm | --rollback --confirm]";
const hash = (text) => createHash("sha256").update(text).digest("hex");

class Refusal extends Error {}
function requireSafe(condition, reason) {
  if (!condition) throw new Refusal(reason);
}

function read(root, name) {
  const file = join(root, name);
  let path = root;
  for (const part of relative(root, file).split(sep)) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    requireSafe(
      path === file ? stat.isFile() && stat.nlink === 1 : stat.isDirectory(),
      `${name}: unsafe path`,
    );
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    readFileSync(file),
  );
}

// V2 tests both the raw subject and tool:subject. In particular "read"
// also matches a shell command named read, and "shell:git" is itself a
// possible command. Keep those literal matches in the project layer.
function convert(pattern) {
  // The legacy " *" suffix is optional even for a tool name.
  const prefix = /^([\w.-]+) \*$/.exec(pattern)?.[1];
  if (prefix) {
    if (
      prefix.includes("_") ||
      ["edit", "write", "patch", "shell"].includes(prefix)
    )
      return null;
    return [{ shell: pattern }, { tool: prefix }];
  }
  if (
    /^[\w.-]+(?: [\w./@=+-]+)*(?: \*)?$/.test(pattern) &&
    pattern.includes(" ")
  )
    return [{ shell: pattern }];
  const qualified = /^shell:([\w./@=+-]+(?: [\w./@=+-]+)*(?: \*)?)$/.exec(
    pattern,
  );
  if (qualified) return [{ shell: qualified[1] }, { shell: pattern }];
  const tool =
    /^(read|glob|grep|question|webfetch|websearch|skill)(?::\*)?$/.exec(
      pattern,
    )?.[1];
  if (tool)
    return [tool === "read" ? { read: "*" } : { tool }, { shell: pattern }];
  return null;
}

function plan(text) {
  requireSafe(text !== null, `${permissionsFile}: missing policy`);
  const source = JSON.parse(text);
  // JSON.parse alone silently accepts duplicate keys.
  parse(text, { schema: "json" });
  const policy = { version: 1, allow: [], ask: [], deny: [] };
  const blocked = [];
  if (source.version === 1 || (source.version === 2 && Object.hasOwn(source,"profiles"))) {
    requireSafe(
      Array.isArray(source.profiles),
      `${permissionsFile}: invalid V${source.version} profiles`,
    );
    blocked.push(
      `V${source.version}: ${source.profiles.length} profiles; built-in role grants require role-specific review`,
    );
  } else {
    requireSafe(
      parseProjectPermissions(source),
      `${permissionsFile}: unsupported version`,
    );
    for (const effect of groups) {
      for (const [index, pattern] of source[effect].entries()) {
        const rules = convert(pattern);
        if (rules) policy[effect].push(...rules);
        else
          blocked.push(
            `${effect}[${index}]: ambiguous tool, integration or pattern`,
          );
      }
    }
  }
  validateConfiguration(policy, schema, base);
  return { version: source.version, policy, blocked };
}

// Native settings can override global restrictions. Only mirror rules
// already present verbatim, before all existing entries: each new match
// is then superseded by the original, including every manual exception.
function render(text, policy) {
  if (text === null) return { text, count: 0 };
  requireSafe(
    !text.includes(marker),
    `${config}: migration marker already present`,
  );
  const prior = readPermissionRules(text) ?? [];
  const { project } = readIntegrationPermissionLayers(text);
  const rules = [];
  for (const effect of groups) {
    for (const entry of policy[effect]) {
      const action = entry.tool ?? Object.keys(entry)[0];
      const resource = entry.tool ? "*" : entry[action];
      if (resource.includes(":")) continue;
      const match = project.find(
        (r) =>
          r.action === action && r.resource === resource && r.effect === effect,
      );
      if (match && !rules.includes(match)) rules.push(match);
    }
  }
  if (!rules.length) return { text, count: 0 };
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const block = [
    "",
    `    ${marker} begin`,
    ...rules.map((r) => `    ${JSON.stringify(r)},`),
    `    ${marker} end`,
    "",
  ].join(newline);
  // Use the existing JSONC reader to distinguish the top-level array
  // from comments, strings and nested agent permissions.
  for (const token of text.matchAll(
    /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\[/g,
  )) {
    if (token[0] !== "[") continue;
    const offset = token.index + 1;
    const next = text.slice(0, offset) + block + text.slice(offset);
    try {
      if (
        JSON.stringify(readPermissionRules(next)) ===
        JSON.stringify([...rules, ...prior])
      )
        return {
          text: next,
          count: rules.length,
          offset,
          length: block.length,
        };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Refusal(`${config}: cannot locate permissions array safely`);
}

function replace(root, name, before, after) {
  const file = join(root, name);
  requireSafe(read(root, name) === before, `${name}: changed during migration`);
  if (before === after) return;
  if (after === null) return unlinkSync(file);
  if (before === null) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    return writeFileSync(file, after, { flag: "wx", mode: 0o600, flush: true });
  }
  const draft = `${file}.${randomUUID()}`;
  try {
    writeFileSync(draft, after, {
      flag: "wx",
      mode: lstatSync(file).mode & 0o777,
      flush: true,
    });
    requireSafe(
      read(root, name) === before,
      `${name}: changed during migration`,
    );
    renameSync(draft, file);
  } finally {
    if (lstatSync(draft, { throwIfNoEntry: false })) unlinkSync(draft);
  }
}

function rollback(root) {
  const record = read(root, receipt);
  requireSafe(record !== null, `${receipt}: no migration to roll back`);
  const state = JSON.parse(record);
  const yaml = read(root, base);
  requireSafe(
    state.version === 1 && (yaml === null || hash(yaml) === state.yaml),
    `${base}: changed since migration`,
  );
  if (state.native) {
    const current = read(root, config);
    const { before, after, offset, length } = state.native;
    requireSafe(
      current !== null && [before, after].includes(hash(current)),
      `${config}: changed since migration`,
    );
    if (hash(current) === after) {
      const original =
        current.slice(0, offset) + current.slice(offset + length);
      requireSafe(
        hash(original) === before &&
          yaml !== null &&
          render(original, parse(yaml)).text === current,
        `${receipt}: invalid native block`,
      );
      replace(root, config, current, original);
    }
  }
  replace(root, base, yaml, null);
  replace(root, receipt, record, null);
  console.log("Rolled back permission migration");
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["dry-run", "apply", "confirm", "rollback", "help"].map((k) => [
        k,
        { type: "boolean" },
      ]),
    ),
  });
  if (values.help) return console.log(usage);
  requireSafe(
    positionals.length === 1 &&
      [values.apply, values.rollback, values["dry-run"]].filter(Boolean)
        .length <= 1,
    usage,
  );
  requireSafe(
    Boolean(values.confirm) === Boolean(values.apply || values.rollback),
    usage,
  );
  const root = realpathSync(positionals[0]);
  requireSafe(
    lstatSync(root).isDirectory() && projectRoot(root) === root,
    "Use the main project root",
  );
  if (values.rollback) return rollback(root);
  const source = read(root, permissionsFile);
  const { version, policy, blocked } = plan(source);
  if (read(root, base) !== null || read(root, receipt) !== null)
    blocked.push("Existing base.yaml or migration receipt");
  for (const path of [
    ".muagba/defaults/permissions",
    ".muagba/local/permissions.yaml",
    ...["day.yaml", "night.yaml", "roles", "mcp", "plugins"].map(
      (name) => `.muagba/permissions/${name}`,
    ),
  ]) {
    if (lstatSync(join(root, path), { throwIfNoEntry: false }))
      blocked.push(`${path}: review interacting layers`);
  }
  const original = read(root, config);
  const next = render(original, policy);
  console.log(
    JSON.stringify({
      mode: values.apply ? "apply" : "dry-run",
      version,
      counts: Object.fromEntries(groups.map((k) => [k, policy[k].length])),
      native: next.count,
      blocked,
    }),
  );
  requireSafe(!blocked.length, "Automatic migration blocked");
  if (!values.apply) return;
  const yaml = stringify(policy);
  // Never back up private approvals or the contents of opencode.jsonc.
  const record = JSON.stringify({
    version: 1,
    yaml: hash(yaml),
    native: next.count
      ? {
          before: hash(original),
          after: hash(next.text),
          offset: next.offset,
          length: next.length,
        }
      : null,
  });
  replace(root, receipt, null, record);
  try {
    requireSafe(
      read(root, permissionsFile) === source,
      `${permissionsFile}: changed during migration`,
    );
    replace(root, base, null, yaml);
    replace(root, config, original, next.text);
  } catch (error) {
    rollback(root);
    throw error;
  }
}

try {
  main();
} catch (error) {
  console.error(
    error instanceof Refusal
      ? error.message
      : "Invalid policy, configuration or migration state; check project files and permissions",
  );
  process.exitCode = 1;
}
