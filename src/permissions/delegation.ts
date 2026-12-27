import { join } from "node:path";
import { readConfiguration } from "../configuration/index.ts";
import type { Rule } from "../permissions.ts";
import schema from "./defaults/delegation.schema.json" with { type: "json" };

const policy = readConfiguration(
  join(import.meta.dirname, "defaults/delegation.yaml"),
  schema,
);
const direct = new Set(policy.directDispatch as string[]);
const blocked = new Set([...direct, ...(policy.workerOnlyDeny as string[])]);
const omit = new Set(policy.omitParentEffects as string[]);

export function blocksDirectDispatch(tool: string) {
  return direct.has(tool);
}

export function workerPermissions(parent: Rule[], rolePolicy: boolean): Rule[] {
  return [
    ...parent.filter((rule) => !rolePolicy || !omit.has(rule.effect)),
    ...Array.from(blocked, (action) => ({
      action,
      resource: "*",
      effect: "deny" as const,
    })),
  ];
}
