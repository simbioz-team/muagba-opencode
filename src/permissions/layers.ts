import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  parseConfiguration,
  validateConfiguration,
} from "../configuration/index.ts";
import { ruleMatches } from "../night.ts";
import { fallback } from "./project-defaults.ts";
import { mechanisms } from "../configuration/general.ts";
import type { Rule } from "../permissions.ts";
import {
  connectionPolicyDir,
  installedPolicyDir,
  type ConnectionDecision,
} from "./connection-rules.ts";
import schema from "./layers.schema.json" with { type: "json" };
import profileSchema from "./launch-profile.schema.json" with { type: "json" };

const effects = ["allow", "ask", "deny"] as const;
type Effect = Rule["effect"];
type Decision = { effect: Effect; source: string };
type Match = Decision & { file?: string; group: Effect; position: number };
type Entry = Rule & {
  file: string;
  group: Effect;
  position: number;
  legacy?: boolean;
};
type GroupItem = Record<string, string> & { effect?: Effect };

// Check even missing targets: a broken directory link must not disable policy.
function inspect(main: string, name: string, directory = false) {
  let path = main;
  const parts = name.split("/");
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    const last = index === parts.length - 1;
    if (last && !directory ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(
        `${path}: ожидается обычный путь без символических ссылок`,
      );
    }
    if (last) return stat;
  }
}

function readLayer(
  main: string,
  name: string,
  profile = false,
  preview?: ReadonlyMap<string,string|null>,
): Entry[] | undefined {
  const replacement=preview?.get(name)
  if (replacement===null) return
  const file=join(main,name)
  const text=replacement ?? readText(main,name)
  if (text===undefined) return
  return parseLayer(text,file,name,profile)
}

function readText(main:string,name:string) {
  const stat = inspect(main, name);
  if (!stat) return;
  const file = join(main, name);
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let text: string;
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino)
      throw new Error(`${file}: файл заменён`);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  return text
}

function parseLayer(text:string,file:string,name:string,profile:boolean) {
  const values = parseConfiguration(text, file);
  const entries: Entry[] = [];
  if (profile && ("rules" in values || !Object.keys(values).length)) {
    validateConfiguration(values, profileSchema, file);
    for (const [index, rule] of ((values.rules ?? []) as Rule[]).entries()) {
      entries.push({
        ...rule,
        file: name,
        group: rule.effect,
        position: index + 1,
        legacy: true,
      });
    }
  } else {
    validateConfiguration(values, schema, file);
    for (const group of effects) {
      const items = (values[group] ?? []) as GroupItem[];
      for (const [index, item] of items.entries()) {
        const { effect = group, ...subject } = item;
        const [[action, resource]] = Object.entries(subject);
        entries.push({
          action,
          resource,
          effect,
          file: name,
          group,
          position: index + 1,
        });
      }
    }
  }
  return effects.flatMap((effect) =>
    entries.filter((entry) => entry.effect === effect),
  );
}

function readRoles(main: string, directory: string,preview?:ReadonlyMap<string,string|null>) {
  const roles = new Map<string, Entry[]>();
  const names=new Set(inspect(main,directory,true)?readdirSync(join(main,directory)):[])
  for (const path of preview?.keys() ?? []) if (path.startsWith(directory+"/")) names.add(path.slice(directory.length+1))
  for (const name of names) {
    if (!name.endsWith(".yaml")) continue;
    if (!/^[\w-]+\.yaml$/.test(name))
      throw new Error(`${directory}/${name}: недопустимое имя роли`);
    const file = `${directory}/${name}`;
    if (preview?.get(file)===null) continue
    const entries = readLayer(main, file,false,preview);
    if (!entries) throw new Error(`${file}: файл роли исчез при загрузке`);
    roles.set(name.slice(0, -5), entries);
  }
  return roles;
}

function matches(entry: Entry, action: string, resource: string) {
  if (!entry.legacy && entry.action === "tool") {
    return ruleMatches(entry.resource, action === "tool" ? resource : action);
  }
  if (!ruleMatches(entry.action, action)) return false;
  return (
    ruleMatches(entry.resource, resource) ||
    (!entry.legacy &&
      action === "shell" &&
      entry.resource.endsWith(" *") &&
      entry.resource.slice(0, -2) === resource)
  );
}

export function loadLayers(main: string, mode: "day" | "night",preview?:ReadonlyMap<string,string|null>) {
  main = resolve(main);
  const policy = mechanisms(main)?.permissions;
  if (policy === "legacy") return;
  const base = readLayer(main, `${connectionPolicyDir}/base.yaml`,false,preview);
  if (!base && policy)
    throw new Error(`${connectionPolicyDir}/base.yaml: база многослойной политики не установлена`);
  if (!base) return;
  if (mode !== "day" && mode !== "night")
    throw new Error("Неизвестный режим разрешений");
  const defaults = installedPolicyDir;
  const defaultBase = readLayer(main, `${defaults}/base.yaml`,false,preview);
  const defaultRoles = readRoles(main, `${defaults}/roles`,preview);
  const defaultMode = readLayer(main, `${defaults}/${mode}.yaml`, true,preview);
  const roles = readRoles(main, `${connectionPolicyDir}/roles`,preview);
  const selectedMode = readLayer(
    main,
    `${connectionPolicyDir}/${mode}.yaml`,
    true,
    preview,
  );
  const local = readLayer(main, ".muagba/local/permissions.yaml",false,preview);

  function decide(
    action: string,
    resource: string,
    role: string | undefined,
    connection?: ConnectionDecision,
  ) {
    const trace: Match[] = [];
    function apply(entries: Entry[] = []) {
      for (const entry of entries) {
        if (!matches(entry, action, resource)) continue;
        const { effect, file, group, position } = entry;
        trace.push({ effect, source: file, file, group, position });
      }
    }
    function applyConnection() {
      if (!connection) return;
      trace.push({
        effect: connection.effect,
        source: connection.source,
        group: connection.effect,
        position: 0,
      });
    }
    apply(defaultBase);
    if (role) apply(defaultRoles.get(role));
    apply(defaultMode);
    if (connection?.layer === "defaults") applyConnection();
    apply(base);
    if (connection?.layer !== "defaults" && connection?.layer !== "fallback")
      applyConnection();
    if (role) apply(roles.get(role));
    apply(selectedMode);
    apply(local);
    if (!trace.length && connection?.layer === "fallback") applyConnection();
    const { effect, source } = trace.at(-1) ?? {
      effect: fallback.unmatched,
      source: "default",
    };
    return { effect, source, trace };
  }
  // Only disjoint literal prefixes prove a file expansion cannot match.
  // Preserve the actual restriction and provenance even without a base grant.
  function fileRestriction(command: string, role?: string): Match | undefined {
    const prefix = (text:string)=>text.split("*",1)[0].replace(/\s+/g," ")
    const literal = prefix(command)
    let question: Match | undefined
    for (const entries of [defaultBase, role && defaultRoles.get(role), defaultMode, base,
      role && roles.get(role), selectedMode, local]) {
      if (!entries) continue
      for (const {action,resource,effect,file,group,position} of entries) {
        if (effect === "allow" || !ruleMatches(action,"shell")) continue
        const pattern = prefix(resource)
        if (!literal.startsWith(pattern) && !pattern.startsWith(literal)) continue
        question = {effect,source:file,file,group,position}
        if (effect === "deny") return question
      }
    }
    return question
  }
  return { decide, fileRestriction };
}
