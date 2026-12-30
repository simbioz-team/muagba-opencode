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
import { fallback, ownerApproval } from "./project-defaults.ts";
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
) {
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
  if ("unmatched" in values && name !== `${connectionPolicyDir}/base.yaml`)
    throw new Error(`${file}: unmatched разрешён только в базе проекта`);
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
  const sorted = effects.flatMap((effect) =>
    entries.filter((entry) => entry.effect === effect),
  );
  return { entries: sorted, trusted: values.unmatched === "allow" };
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
    const layer = readLayer(main, file,false,preview);
    if (!layer) throw new Error(`${file}: файл роли исчез при загрузке`);
    roles.set(name.slice(0, -5), layer.entries);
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

// A literal prefix or suffix can prove two glob patterns disjoint. With
// multiple stars, retain ambiguous restrictions rather than guessing files.
function mayOverlap(left: string, right: string) {
  const a = left.replace(/ +/g, " ")
  const b = right.replace(/ +/g, " ")
  if (!b.includes("*")) return ruleMatches(a, b)
  if (!a.includes("*")) return ruleMatches(b, a)
  const start = (s:string) => s.slice(0, s.indexOf("*"))
  const end = (s:string) => s.slice(s.lastIndexOf("*")+1)
  return (a.startsWith(start(b)) || b.startsWith(start(a))) &&
    (a.endsWith(end(b)) || b.endsWith(end(a)))
}

export const personalPermissions = ".muagba/local/permissions.yaml"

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
  const local = readLayer(main, personalPermissions,false,preview);

  function decide(
    action: string,
    resource: string,
    role: string | undefined,
    connection?: ConnectionDecision,
    overlap?: {patterns: string[]; ignoreCase?: boolean; matches?: (rule:string)=>boolean},
  ) {
    const trace: Match[] = [];
    // Resolve each overlapping restriction in layer order before combining
    // files. An exception for one path cannot grant the rest of the glob.
    const partial = new Map<string, Match>()
    function apply(entries: Entry[] = []) {
      for (const entry of entries) {
        const { effect, file, group, position } = entry;
        const match = { effect, source: file, file, group, position }
        if (!matches(entry, action, resource)) {
          if (!overlap || !ruleMatches(entry.action, action)) continue
          const fold = (s:string) => overlap.ignoreCase ? s.toLowerCase() : s
          const applies = overlap.matches && !entry.resource.includes("*")
            ? overlap.matches(entry.resource)
            : overlap.patterns.some(pattern=>mayOverlap(fold(pattern),fold(entry.resource)))
          if (!applies) continue
          for (const pattern of partial.keys()) {
            if (!matches(entry, action, pattern)) continue
            // An overriding allow explains why the general grant still
            // applies. Never turn it into a grant for an unmatched list.
            if (effect === "allow" && trace.at(-1)?.effect === "allow")
              trace.push(partial.get(pattern)!, match)
            partial.delete(pattern)
          }
          if (effect !== "allow") partial.set(entry.resource, match)
          continue
        }
        partial.clear()
        trace.push(match);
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
    apply(defaultBase?.entries);
    if (role) apply(defaultRoles.get(role));
    apply(defaultMode?.entries);
    if (connection?.layer === "defaults") applyConnection();
    apply(base.entries);
    if (connection?.layer !== "defaults" && connection?.layer !== "fallback")
      applyConnection();
    if (role) apply(roles.get(role));
    apply(selectedMode?.entries);
    apply(local?.entries);
    for (const restriction of partial.values()) {
      if (trace.at(-1)?.effect !== "deny") trace.push(restriction)
    }
    if (!trace.length && connection?.layer === "fallback" &&
        !(base.trusted && connection.effect === "ask" && !connection.boundary)) applyConnection();
    const { effect, source } = trace.at(-1) ?? {
      effect: base.trusted ? "allow" as const : fallback.unmatched,
      source: base.trusted ? `${connectionPolicyDir}/base.yaml: unmatched` : "default",
    };
    if (base.trusted && effect !== "deny" && ownerApproval(action)) {
      const source = "ownerConnection";
      trace.push({effect:"ask", source, group:"ask", position:0});
      return {effect:"ask" as const, source, trace};
    }
    return { effect, source, trace };
  }
  return { decide, trusted: base.trusted };
}
