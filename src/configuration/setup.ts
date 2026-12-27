import { readFileSync } from "node:fs"
import {
  initializeProjectConfiguration, readProjectConfiguration,
  type ConfigurationDefinition, type ConfigurationEntryPoint,
} from "./index.ts"

export type ConfigurationSetup = {
  definitions: readonly ConfigurationDefinition[]
  entryPoints?: readonly ConfigurationEntryPoint[]
}
type Initialize = (setup?: ConfigurationSetup) => ReturnType<typeof setupProjectConfiguration>

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8")

export function setupProjectConfiguration(
  root: string, additional: readonly ConfigurationDefinition[] = [], setup?: ConfigurationSetup,
) {
  const { version } = JSON.parse(read("../../package.json"))
  const schema = JSON.parse(read("./schemas/config.schema.json"))
  const manifest = initializeProjectConfiguration(root, version, [{
    path: "config.yaml",
    description: "Общие настройки MUAGBA. Параметры подсистем находятся в одноимённых каталогах.",
    example: "{}",
    schemaVersion: 1,
    defaults: read("./defaults/config.yaml"),
    schema,
  }, ...additional, ...(setup?.definitions ?? [])], setup?.entryPoints)
  readProjectConfiguration(root, "config.yaml", version, [1], schema)
  return manifest
}

export function configurationSetupTool(
  root: string, definitions = (): readonly ConfigurationDefinition[] => [],
  initializeProject = (_root: string, initialize: Initialize) => initialize(),
) {
  return {
    name: "muagba_setup_configuration",
    description: "Initialize .muagba defaults and configuration in the current project without overwriting existing files.",
    input: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({
      content: JSON.stringify(initializeProject(root, setup => setupProjectConfiguration(root, definitions(), setup))),
    }),
  }
}
