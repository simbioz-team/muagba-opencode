import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { ConfigurationDefinition } from "../configuration/index.ts"
import type { ConfigurationSetup } from "../configuration/setup.ts"
import { withGitUpdateLock } from "../configuration/git-update-lock.ts"

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8")
const exists = (root: string, path: string) => lstatSync(join(root, path), { throwIfNoEntry: false })

export function checksConfigurationDefinitions(): ConfigurationDefinition[] {
  const profiles: Record<string, Pick<ConfigurationDefinition, "description" | "example" | "schemaVersion">> =
    JSON.parse(read("./profile-files.json"))
  const schema = JSON.parse(read("./schema.json"))
  return Object.entries(profiles).map(([name, definition]) => ({
    ...definition,
    path: `checks/${name}.yaml`,
    defaults: read(`./defaults/${name}.yaml`),
    schema: schema.$defs[name],
    ...(name === "checks" ? {
      redactDetails: (path: readonly string[]) => path.length === 2 && ["command","inputs"].includes(path[1]),
    } : {}),
  }))
}

export function usesChecksLauncher(root: string) {
  const path = ".opencode/check.sh"
  const current = exists(root,path)
  return !!current?.isFile() && !!(current.mode & 0o100) &&
    readFileSync(join(root,path),"utf8") === read("./check.sh")
}

export function checksSetup(root: string, permitExistingManifest = false): ConfigurationSetup {
  const launcher = read("./check.sh")
  const current = exists(root, ".opencode/check.sh")
  // An exact launcher with no manifest can be left by an interrupted first
  // setup. A pre-existing project script or profile requires explicit migration.
  const sameLauncher = current?.isFile() && readFileSync(join(root, ".opencode/check.sh"), "utf8") === launcher
  if ((!permitExistingManifest && exists(root, ".muagba/manifest.json")) || exists(root, ".claude/check.sh")
      || (current && !sameLauncher)
      || (!sameLauncher && (exists(root, ".muagba/checks") || exists(root, ".muagba/defaults/checks")))) {
    return { definitions: [] }
  }
  const resolverPath = ".opencode/plugin-root"
  const resolver = exists(root, resolverPath)
  const resolverTemplate = read(`../../template/${resolverPath}`)
  if (resolver) {
    if (!resolver.isFile() || !(resolver.mode & 0o100)
        || readFileSync(join(root, resolverPath), "utf8") !== resolverTemplate) {
      throw new Error(`${resolverPath}: отличается от штатного; нужен совместимый резолвер`)
    }
  }
  return {
    definitions: checksConfigurationDefinitions(),
    entryPoints: [
      { path: ".opencode/check.sh", text: launcher, mode: 0o755 },
      ...(!resolver ? [{
        path: resolverPath, text: resolverTemplate, mode: 0o755,
      }] : []),
    ],
  }
}

export function withChecksSetup<T>(root: string, install: (setup: ConfigurationSetup) => T): T {
  return withGitUpdateLock(root,()=>install(checksSetup(root)))
}
