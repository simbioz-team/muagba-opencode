import { readFileSync } from "node:fs"
import { readProjectConfiguration, readProjectManifest } from "./manifest.ts"

export type Mechanisms = {
  orchestration?: "managed" | "native"
  permissions?: "layered" | "legacy"
  checks?: "planner" | "legacy"
}

const read = (file:string) => readFileSync(new URL(file,import.meta.url),"utf8")
export const generalConfigurationFile = "config.yaml"
const schema = JSON.parse(read("./schemas/config.schema.json"))
export const generalConfiguration = {
  path: generalConfigurationFile,
  description: "Общие настройки MUAGBA. Состав правил подсистем настраивается отдельно.",
  example: "mechanisms:\n  orchestration: managed\n  permissions: layered\n  checks: planner\nupdates:\n  autoApplyCompatible: false",
  schemaVersion: 1,
  defaults: read("./defaults/config.yaml"),
  schema,
}

export function readGeneralConfiguration(root:string, installedVersion?:string) {
  const manifest = readProjectManifest(root)
  if (!Object.hasOwn(manifest?.schemaVersions ?? {},generalConfigurationFile)) return
  const version = installedVersion ?? JSON.parse(read("../../package.json")).version as string
  return readProjectConfiguration(root,generalConfigurationFile,version,[generalConfiguration.schemaVersion],schema)
}

export function mechanisms(root:string) {
  return readGeneralConfiguration(root)?.value.mechanisms as Mechanisms | undefined
}
