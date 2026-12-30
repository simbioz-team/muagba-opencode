import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { checksConfigurationDefinitions, checksSetup, usesChecksLauncher } from "../checks/setup.ts"
import { readProjectManifest, type ConfigurationProposal } from "../configuration/index.ts"
import { generalConfiguration, mechanisms } from "../configuration/general.ts"
import {
  effectiveRouting, hasOrchestrationOverrides, orchestrationDefinitions, readOrchestrationSettings,
} from "../orchestration/configuration.ts"
import { permissionsFile } from "../project-permissions.ts"
import { loadLayers } from "../permissions/layers.ts"
import { kinds, route, type CatalogModel } from "../routing.ts"

const permissionBase = ".muagba/permissions/base.yaml"
const unconfiguredPermissionBase = readFileSync(new URL("../permissions/defaults/layer.yaml",import.meta.url),"utf8")

function legacyPermissionIssue(root: string) {
  const command = 'node scripts/permission-migrate.mjs "$PROJECT" --dry-run'
  if (!existsSync(join(root,permissionsFile)))
    return `есть неподключённые правила. Сверьте слои вручную по плану разрешений`
  const script = fileURLToPath(new URL("../../scripts/permission-migrate.mjs",import.meta.url))
  const preview = spawnSync(process.execPath,[script,root,"--dry-run"],{encoding:"utf8",timeout:5000})
  try {
    const report = JSON.parse(preview.stdout ?? "") as { blocked: string[] }
    if (report.blocked.length)
      return `штатный перенос требует ручной сверки: ${report.blocked.join("; ")}. Предпросмотр: ${command}`
    if (preview.status === 0)
      return `штатный перенос доступен для явного подтверждения. Предпросмотр: ${command}`
  } catch { /* The migration script has no report for an unreadable source. */ }
  return `не удалось подтвердить перенос прежних правил. Предпросмотр: ${command}`
}

export function projectConfigurationProposal(root: string, catalog:CatalogModel[]): ConfigurationProposal {
  const manifest = readProjectManifest(root)
  const active = mechanisms(root)
  const wanted: NonNullable<ConfigurationProposal["mechanisms"]> = {}
  const missing: NonNullable<ConfigurationProposal["missing"]> = []
  const equivalent: NonNullable<ConfigurationProposal["equivalentMechanisms"]> = []
  const dormantManaged = active?.orchestration === "managed" && !hasOrchestrationOverrides(root)
  const settings=readOrchestrationSettings(root)
  if (settings?.managed && !effectiveRouting(root,settings))
    missing.push({path:".muagba/orchestration/routing.yaml",reason:"Для managed отсутствует маршрутизация ролей"})
  let orchestration = orchestrationDefinitions()
  let routingEvidence: unknown
  if (!active?.orchestration || dormantManaged) {
    try {
      if (settings?.managed !== undefined) {
        wanted.orchestration = settings.managed ? "managed" : "native"
        equivalent.push("orchestration")
      } else {
        const selected = effectiveRouting(root,settings)
        if (!selected) throw new Error("отсутствует маршрутизация")
        const routes = kinds.flatMap(kind=>[
          route(selected.policy,catalog,{kind,risk:[]},false,undefined,settings?.roles),
          route(selected.policy,catalog,{kind,risk:["предпосылка обновления"]},false,undefined,settings?.roles),
        ])
        routingEvidence = [selected,routes]
        wanted.orchestration = "managed"
      }
    } catch {
      missing.push({path:".muagba/orchestration/routing.yaml",reason:"режим managed требует подтверждённой маршрутизации всех ролей"})
      if (dormantManaged) orchestration = []
    }
  }
  let base: string | undefined
  if (!active?.permissions) {
    if (existsSync(join(root,permissionBase))) {
      loadLayers(root,"day")
      loadLayers(root,"night")
      wanted.permissions = "layered"
      equivalent.push("permissions")
    } else if ([
      permissionsFile,".muagba/permissions",".muagba/defaults/permissions",".muagba/local/permissions.yaml",
    ].some(path=>lstatSync(join(root,path),{throwIfNoEntry:false}))) {
      missing.push({path:permissionBase,reason:legacyPermissionIssue(root)})
    } else {
      wanted.permissions = "layered"
      base = unconfiguredPermissionBase
    }
  }
  const checks = checksConfigurationDefinitions()
  const checksInstalled = checks.every(d=>Object.hasOwn(manifest?.schemaVersions ?? {},d.path))
  const bundledLauncher = checksInstalled && usesChecksLauncher(root)
  let candidate: ReturnType<typeof checksSetup> | undefined
  if (!active?.checks) {
    try {
      if (checksInstalled) {
        if (!bundledLauncher) throw new Error("проект использует собственную точку входа")
        wanted.checks = "planner"
        equivalent.push("checks")
      } else {
        candidate = checksSetup(root,true)
        if (!candidate.entryPoints?.length) throw new Error("проект использует прежний лаунчер или незарегистрированный профиль")
        wanted.checks = "planner"
      }
    } catch (error) {
      missing.push({path:".opencode/check.sh",
        reason:`${error instanceof Error ? error.message : "неизвестный профиль"}. Используйте src.checks.update preview для перехода`})
    }
  }
  return {
    definitions:[generalConfiguration,...orchestration,...(bundledLauncher ? checks : candidate?.definitions ?? [])],
    entryPoints:candidate?.entryPoints, activatingOrchestration:dormantManaged && !!routingEvidence,
    mechanisms:wanted, equivalentMechanisms:equivalent, permissionBase:base, missing, routingEvidence,
  }
}
