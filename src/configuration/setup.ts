import { readFileSync } from "node:fs"
import {
  initializeProjectConfiguration, readProjectConfiguration,
  type ConfigurationDefinition, type ConfigurationEntryPoint,
} from "./index.ts"
import { generalConfiguration } from "./general.ts"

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
  const general = generalConfiguration
  const manifest = initializeProjectConfiguration(root, version,
    [general, ...additional, ...(setup?.definitions ?? [])], setup?.entryPoints)
  readProjectConfiguration(root, general.path, version, [general.schemaVersion], general.schema)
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
