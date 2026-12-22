#!/usr/bin/env node
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readPermissionRules, syncPermissions } from "../src/permissions-config.ts"

const [project, ...manifests] = process.argv.slice(2)
if (!project) {
  console.error("Usage: node scripts/sync-permissions.mjs PROJECT [EXTENSION/opencode.jsonc ...]")
  process.exitCode = 2
} else {
  const file = resolve(project,"opencode.jsonc")
  const template = fileURLToPath(new URL("../template/opencode.jsonc",import.meta.url))
  const sources = manifests.map(path => ({name:path,rules:readPermissionRules(readFileSync(path,"utf8")) ?? []}))
  if (syncPermissions(file,readFileSync(template,"utf8"),sources)) console.log(file)
}
