import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { kinds, normalizeRoutingPolicy, resolvePreset, route, type Limits, type Policy, type Preset, type Work } from "./routing.ts"

type Profiles = Preset["profiles"]
type PresetPatch = { description?: string; profiles?: Profiles; limits?: Limits }
type Answer = Record<string, any>

export const coreSlots = [
  {key:"fast.minimal", profile:"fast", effort:"minimal"},
  {key:"standard.low", profile:"standard", effort:"low"},
  {key:"standard.normal", profile:"standard", effort:"normal"},
  {key:"advanced.normal", profile:"advanced", effort:"normal"},
  {key:"advanced.high", profile:"advanced", effort:"high"},
  {key:"expert.high", profile:"expert", effort:"high"},
] as const

const presetNamePattern = /^[\w.-]+$/
const defaultLimits: Limits = {workers:6, writers:3, experts:2, attempts:3}

function routingPath(root: string) {
  return join(root, ".opencode/routing.json")
}

function readPolicy(root: string): Policy {
  const policy = normalizeRoutingPolicy(JSON.parse(readFileSync(routingPath(root), "utf8")))
  if (!policy) throw new Error("Missing routing policy")
  return policy
}

function readV2(root: string) {
  const policy = readPolicy(root)
  if (policy.version === 2) return policy
  return {
    version: 2 as const,
    active: "default",
    presets: {
      default: {
        profiles: policy.profiles,
        ...(policy.limits ? {limits: policy.limits} : {}),
      },
    },
  }
}

function savePolicy(root: string, policy: Policy) {
  const path = routingPath(root)
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(policy, null, 2) + "\n")
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, {force:true})
    throw error
  }
}

function presetProviders(preset: Preset) {
  const providers = new Set<string>()
  for (const efforts of Object.values(preset.profiles)) for (const refs of Object.values(efforts ?? {}))
    for (const ref of refs ?? []) providers.add(ref.split("/", 1)[0])
  return [...providers].sort()
}

function validatePreset(policy: Policy, name: string, catalog: any[]) {
  if (policy.version !== 2 || !policy.presets[name]) throw new Error(`Unknown routing preset: ${name}`)
  const scenarios: Work[] = []
  for (const kind of kinds) scenarios.push(
    {kind, risk:[]},
    {kind, risk:["risk"]},
    {kind, risk:[], complexity:"high"},
  )
  for (const scenario of scenarios) {
    try { route(policy, catalog, scenario, false, name) }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Invalid routing preset ${name}: ${message}`)
    }
  }
}

function writePreset(root: string, current: Policy, name: string, preset: Preset, catalog: any[]) {
  if (current.version !== 2) throw new Error("Routing policy has no named presets; convert to version 2")
  const candidate = normalizeRoutingPolicy({...current, presets:{...current.presets, [name]:preset}})
  if (!candidate || candidate.version !== 2 || !candidate.presets[name])
    throw new Error("Invalid routing policy")
  validatePreset(candidate, name, catalog)
  savePolicy(root, candidate)
  return candidate.presets[name]
}

export function listRouting(root: string) {
  const policy = readV2(root)
  return {
    version: 2,
    active: policy.active,
    presets: Object.entries(policy.presets).map(([name, preset]) => ({
      name, active: name === policy.active,
      ...(preset.description !== undefined ? {description:preset.description} : {}),
      providers: presetProviders(preset),
      limits: preset.limits,
      profiles: preset.profiles,
    })),
  }
}

export function showRouting(root: string, name?: string) {
  const policy = readV2(root)
  const {name:selected, preset} = resolvePreset(policy, name)
  return {
    version: 2,
    active: policy.active,
    name: selected,
    ...(preset.description !== undefined ? {description:preset.description} : {}),
    providers: presetProviders(preset),
    limits: preset.limits,
    profiles: preset.profiles,
  }
}

export function useRouting(root: string, name: string, catalog: any[]) {
  if (typeof name !== "string" || !name) throw new Error("Preset name required")
  const current = readV2(root)
  if (!current.presets[name]) throw new Error(`Unknown routing preset: ${name}`)
  const candidate: Policy = {...current, active:name}
  validatePreset(candidate, name, catalog)
  savePolicy(root, candidate)
  return {version:2, active:name, previous:current.active, presets:Object.keys(current.presets)}
}

export function addRouting(root: string, name: string, input: PresetPatch, catalog: any[]) {
  if (typeof name !== "string" || !presetNamePattern.test(name))
    throw new Error("Invalid preset name: use letters, digits, dot, dash or underscore")
  const current = readV2(root)
  if (current.presets[name]) throw new Error(`Routing preset already exists: ${name}`)
  if (!input || typeof input !== "object" || !input.profiles)
    throw new Error("Preset profiles are required")
  const raw: Preset = {
    ...(input.description !== undefined ? {description: input.description} : {}),
    profiles: input.profiles,
    ...(input.limits !== undefined ? {limits: input.limits} : {}),
  }
  const preset = writePreset(root, current, name, raw, catalog)
  return {version:2, active:current.active, preset:{name, ...preset}}
}

export function editRouting(root: string, name: string, patch: PresetPatch, catalog: any[]) {
  if (typeof name !== "string" || !name) throw new Error("Preset name required")
  if (!patch || typeof patch !== "object") throw new Error("Nothing to change")
  const current = readV2(root)
  const existing = current.presets[name]
  if (!existing) throw new Error(`Unknown routing preset: ${name}`)
  const next: Preset = {
    ...existing,
    profiles: existing.profiles,
    ...(existing.limits ? {limits: {...existing.limits}} : {}),
  }
  if (patch.description !== undefined) {
    if (typeof patch.description !== "string") throw new Error("Invalid preset description")
    if (patch.description.trim()) next.description = patch.description.trim()
    else delete next.description
  }
  if (patch.profiles !== undefined) {
    if (!patch.profiles || typeof patch.profiles !== "object" || Array.isArray(patch.profiles))
      throw new Error("Invalid preset profiles")
    next.profiles = {...existing.profiles}
    for (const [profile, efforts] of Object.entries(patch.profiles)) {
      if (!efforts || typeof efforts !== "object" || Array.isArray(efforts))
        throw new Error(`Invalid preset profile: ${profile}`)
      next.profiles[profile as keyof Profiles] = {
        ...(existing.profiles[profile as keyof Profiles] ?? {}),
        ...efforts,
      }
    }
  }
  if (patch.limits !== undefined) {
    if (!patch.limits || typeof patch.limits !== "object" || Array.isArray(patch.limits))
      throw new Error("Invalid routing limits")
    next.limits = {...(existing.limits ?? {}), ...patch.limits}
  }
  const preset = writePreset(root, current, name, next, catalog)
  return {version:2, active:current.active, preset:{name, ...preset}}
}

export function deleteRouting(root: string, name: string, confirm: boolean) {
  if (confirm !== true) throw new Error("Deleting a preset requires confirm: true")
  if (typeof name !== "string" || !name) throw new Error("Preset name required")
  const current = readV2(root)
  if (!current.presets[name]) throw new Error(`Unknown routing preset: ${name}`)
  if (name === current.active) throw new Error("Cannot delete active preset; switch to another preset first")
  if (Object.keys(current.presets).length <= 1) throw new Error("Cannot delete the last preset")
  const presets = {...current.presets}
  delete presets[name]
  savePolicy(root, {version:2, active:current.active, presets})
  return {version:2, deleted:name, active:current.active, presets:Object.keys(presets)}
}

type FormField = Record<string, any>

export async function askForm(ctx: any, sessionID: string, title: string, fields: FormField[],
                              signal?: AbortSignal, onCreated?: () => Promise<void>,
                              metadata?: Record<string,string>): Promise<Answer> {
  if (!ctx?.session?.form?.create || !ctx?.session?.form?.get)
    throw new Error("Interactive routing requires OpenCode forms")
  const created = await ctx.session.form.create({sessionID, title, fields, metadata})
  const formID = created?.id ?? created?.data?.id
  if (!formID) throw new Error("Cannot create routing form")
  try {
    await onCreated?.()
    while (!signal?.aborted) {
      const detail = await ctx.session.form.get({sessionID, formID})
      const state = detail?.state ?? detail?.data?.state
      if (state?.status === "answered") return state.answer ?? {}
      if (state?.status === "cancelled") throw new Error(state.message || "Форма отменена")
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error("Отменено")
  } catch (error) {
    try { await ctx.session.form.cancel?.({sessionID, formID, message:"Отменено"}) } catch {}
    throw error
  }
}

function selectField(key: string, title: string, options: [string, string][], opts: any = {}) {
  return {
    key,
    title,
    type: "string",
    required: true,
    ...(opts.description ? {description: opts.description} : {}),
    ...(opts.default !== undefined ? {default: opts.default} : {}),
    options: options.map(([value, label]) => ({value, label})),
    custom: false,
  }
}

function eligibleModels(catalog: any[]) {
  return catalog.filter(model => model && model.enabled !== false && model.status !== "deprecated" &&
    (!model.type || model.type === "chat") && model.capabilities?.tools === true)
}

function modelVariants(model: any) {
  return (model.variants ?? []).map((variant: any) => typeof variant === "string" ? variant : variant?.id)
    .filter((id: unknown): id is string => typeof id === "string" && !!id)
}

const effortSuggestion: Record<string, string[]> = {
  "fast.minimal": ["minimal", "low", "none", "medium", "high", "max"],
  "standard.low": ["low", "minimal", "none", "medium", "high", "max"],
  "standard.normal": ["medium", "normal", "high", "low", "xhigh", "max"],
  "advanced.normal": ["medium", "normal", "high", "low", "xhigh", "max"],
  "advanced.high": ["high", "xhigh", "max", "medium", "low"],
  "expert.high": ["high", "max", "xhigh", "medium", "low"],
}

async function pickModelRef(ctx: any, sessionID: string, slot: typeof coreSlots[number],
                            catalog: any[], signal?: AbortSignal) {
  const models = eligibleModels(catalog)
  const providers = [...new Set(models.map(model => model.providerID))].sort()
  if (!providers.length) throw new Error("No eligible models with tool support in the catalog")
  const providerAnswer = await askForm(ctx, sessionID,
    `${slot.key}: выберите провайдера`,
    [selectField("provider", `Провайдер для слота ${slot.key}`, providers.map(provider => [provider, provider]))],
    signal)
  const providerID = String(providerAnswer.provider)
  if (!providers.includes(providerID)) throw new Error(`Provider unavailable: ${providerID}`)
  const providerModels = models.filter(model => model.providerID === providerID)
    .sort((a, b) => String(a.name ?? a.id).localeCompare(String(b.name ?? b.id)))
  if (!providerModels.length) throw new Error(`No eligible models for provider ${providerID}`)
  const modelAnswer = await askForm(ctx, sessionID,
    `${slot.key}: выберите модель провайдера ${providerID}`,
    [selectField("model", `Модель для слота ${slot.key} (${providerID})`,
      providerModels.map(model => [String(model.id), `${model.name ?? model.id} — ${model.id}`]))],
    signal)
  const modelID = String(modelAnswer.model)
  const model = providerModels.find(candidate => String(candidate.id) === modelID)
  if (!model) throw new Error(`Model unavailable: ${providerID}/${modelID}`)
  let variant = ""
  const variants = modelVariants(model)
  if (variants.length) {
    const suggested = (effortSuggestion[slot.key] ?? []).find(id => variants.includes(id)) ?? variants[0]
    const variantAnswer = await askForm(ctx, sessionID,
      `${slot.key}: выберите усилие для ${providerID}/${modelID}`,
      [selectField("variant", `Усилие для ${model.name ?? modelID}`,
        variants.map(id => [id, id]), {default:suggested})],
      signal)
    variant = String(variantAnswer.variant ?? suggested)
    if (!variants.includes(variant)) throw new Error(`Variant unavailable: ${variant}`)
  }
  return `${providerID}/${modelID}${variant ? "#" + variant : ""}`
}

async function pickPresetName(ctx: any, sessionID: string, policy: ReturnType<typeof readV2>,
                              title: string, excludeActive = false, signal?: AbortSignal) {
  const names = Object.keys(policy.presets).filter(name => !excludeActive || name !== policy.active)
  if (!names.length) throw new Error("No presets available")
  const answer = await askForm(ctx, sessionID, title,
    [selectField("name", title, names.map(name => [name, name === policy.active ? `${name} (активный)` : name]))],
    signal)
  const name = String(answer.name)
  if (!names.includes(name)) throw new Error(`Unknown routing preset: ${name}`)
  return name
}

export async function wizardAdd(ctx: any, root: string, catalog: any[], sessionID: string, signal?: AbortSignal) {
  const current = readV2(root)
  const answer = await askForm(ctx, sessionID, "Новый пресет маршрутизации", [
    {key:"name", title:"Имя пресета", type:"string", required:true, pattern:"^[\\w.-]+$"},
  ], signal)
  const name = String(answer.name ?? "").trim()
  if (!presetNamePattern.test(name)) throw new Error("Invalid preset name: use letters, digits, dot, dash or underscore")
  if (current.presets[name]) throw new Error(`Routing preset already exists: ${name}`)
  const profiles: Profiles = {}
  for (const slot of coreSlots) {
    const ref = await pickModelRef(ctx, sessionID, slot, catalog, signal)
    const efforts = profiles[slot.profile] ?? {}
    profiles[slot.profile] = {...efforts, [slot.effort]: [ref]}
  }
  const limits = current.presets[current.active]?.limits
    ? structuredClone(current.presets[current.active].limits)
    : {...defaultLimits}
  const result = addRouting(root, name, {profiles, limits}, catalog)
  return {...result, message:`Пресет ${name} сохранён; активный пресет не изменён (${current.active}).`}
}

export async function wizardEdit(ctx: any, root: string, catalog: any[], sessionID: string,
                                 name?: string, signal?: AbortSignal) {
  const current = readV2(root)
  const target = name?.trim() || await pickPresetName(ctx, sessionID, current,
    "Какой пресет изменить?", false, signal)
  if (!current.presets[target]) throw new Error(`Unknown routing preset: ${target}`)
  const working: Preset = structuredClone(current.presets[target])
  for (;;) {
    const menuOptions: [string, string][] = coreSlots.map(slot => {
      const refs = working.profiles[slot.profile]?.[slot.effort] ?? []
      return [`slot:${slot.key}`, `${slot.key} — ${refs.join(" → ") || "не задано"}`]
    })
    menuOptions.push(["limits", `limits — ${JSON.stringify(working.limits ?? defaultLimits)}`])
    menuOptions.push(["description", `description — ${working.description ?? "—"}`])
    menuOptions.push(["save", "Сохранить и выйти"])
    menuOptions.push(["cancel", "Отменить изменения"])
    const menu = await askForm(ctx, sessionID, `Изменить пресет ${target}: что изменить?`,
      [selectField("target", "Что изменить?", menuOptions)], signal)
    const choice = String(menu.target)
    if (choice === "cancel") return {cancelled:true, name:target}
    if (choice === "save") {
      const preset = {name:target, ...working}
      // Full replacement keeps removed description/limits explicit.
      const candidate = normalizeRoutingPolicy({...current, presets:{...current.presets, [target]:working}})
      if (!candidate || candidate.version !== 2 || !candidate.presets[target])
        throw new Error("Invalid routing policy")
      validatePreset(candidate, target, catalog)
      savePolicy(root, candidate)
      return {version:2, active:candidate.active, preset}
    }
    if (choice === "limits") {
      const limits: Limits = working.limits ?? {...defaultLimits}
      const fields = (["workers","writers","experts","attempts"] as const).map(key => ({
        key, title:key, type:"integer", required:true, minimum:1, default: limits[key] ?? defaultLimits[key],
      }))
      const answer = await askForm(ctx, sessionID, `Лимиты пресета ${target}`, fields, signal)
      working.limits = {
        workers:Number(answer.workers), writers:Number(answer.writers),
        experts:Number(answer.experts), attempts:Number(answer.attempts),
      }
      continue
    }
    if (choice === "description") {
      const answer = await askForm(ctx, sessionID, `Описание пресета ${target}`, [
        {key:"description", title:"Описание (пусто — удалить)", type:"string", required:false,
          ...(working.description ? {default:working.description} : {})},
      ], signal)
      const description = String(answer.description ?? "").trim()
      if (description) working.description = description
      else delete working.description
      continue
    }
    if (choice.startsWith("slot:")) {
      const slot = coreSlots.find(candidate => choice === `slot:${candidate.key}`)
      if (!slot) throw new Error(`Unknown slot: ${choice}`)
      const currentRefs = [...(working.profiles[slot.profile]?.[slot.effort] ?? [])]
      const actions: [string, string][] = [
        ["replace", "Заменить основную модель"],
        ["add", "Добавить резервную модель"],
        ...(currentRefs.length > 1 ? [["remove", "Удалить модель из слота"] as [string, string]] : []),
        ["back", "Назад"],
      ]
      const actionAnswer = await askForm(ctx, sessionID, `Слот ${slot.key}: действие`,
        [selectField("action", "Что сделать со слотом?", actions)], signal)
      const action = String(actionAnswer.action)
      if (action === "back") continue
      if (action === "replace" || action === "add") {
        const ref = await pickModelRef(ctx, sessionID, slot, catalog, signal)
        const next = action === "replace" ? [ref, ...currentRefs.slice(1)] : [...currentRefs, ref]
        working.profiles[slot.profile] = {
          ...(working.profiles[slot.profile] ?? {}),
          [slot.effort]: next,
        }
        continue
      }
      if (action === "remove") {
        if (currentRefs.length <= 1) throw new Error("Cannot remove the only model from a slot")
        const removal = await askForm(ctx, sessionID, `Удалить модель из ${slot.key}`, [
          selectField("index", "Модель", currentRefs.map((ref, index) =>
            [String(index), `${index === 0 ? "основная" : `резерв ${index}`}: ${ref}`])),
        ], signal)
        const index = Number(removal.index)
        if (!Number.isInteger(index) || index < 0 || index >= currentRefs.length)
          throw new Error("Invalid model index")
        currentRefs.splice(index, 1)
        working.profiles[slot.profile] = {
          ...(working.profiles[slot.profile] ?? {}),
          [slot.effort]: currentRefs,
        }
        continue
      }
    }
    throw new Error(`Unknown edit choice: ${choice}`)
  }
}

export async function wizardDelete(ctx: any, root: string, sessionID: string,
                                   name?: string, signal?: AbortSignal) {
  const current = readV2(root)
  const target = name?.trim() || await pickPresetName(ctx, sessionID, current,
    "Какой пресет удалить?", true, signal)
  if (!current.presets[target]) throw new Error(`Unknown routing preset: ${target}`)
  if (target === current.active) throw new Error("Cannot delete active preset; switch to another preset first")
  if (Object.keys(current.presets).length <= 1) throw new Error("Cannot delete the last preset")
  const answer = await askForm(ctx, sessionID, `Удалить пресет ${target}?`,
    [selectField("confirm", `Удалить пресет ${target} без возможности восстановления?`,
      [["delete", "Удалить"], ["cancel", "Отмена"]])], signal)
  if (answer.confirm !== "delete") return {cancelled:true, name:target}
  return deleteRouting(root, target, true)
}

export async function wizardUse(ctx: any, root: string, catalog: any[], sessionID: string,
                                name?: string, signal?: AbortSignal) {
  const current = readV2(root)
  const target = name?.trim() || await pickPresetName(ctx, sessionID, current,
    "Какой пресет сделать активным?", false, signal)
  return useRouting(root, target, catalog)
}

export async function runRoutingAction(root: string, catalog: any[], input: any, options: {
  ctx?: any; sessionID?: string; signal?: AbortSignal
} = {}) {
  const {ctx, sessionID, signal} = options
  const interactive = input?.interactive === true
  const needSession = () => {
    if (!ctx || !sessionID) throw new Error("Interactive routing requires a session")
  }
  switch (input?.action) {
    case "list": return listRouting(root)
    case "show": return showRouting(root, input.name)
    case "use":
      if (interactive && !input.name) { needSession(); return wizardUse(ctx, root, catalog, sessionID!, undefined, signal) }
      return useRouting(root, input.name, catalog)
    case "add":
      if (interactive) { needSession(); return wizardAdd(ctx, root, catalog, sessionID!, signal) }
      return addRouting(root, input.name, {
        ...(input.description !== undefined ? {description:input.description} : {}),
        profiles: input.profiles,
        ...(input.limits !== undefined ? {limits:input.limits} : {}),
      }, catalog)
    case "edit":
      if (interactive) { needSession(); return wizardEdit(ctx, root, catalog, sessionID!, input.name, signal) }
      if (typeof input.name !== "string" || !input.name) throw new Error("Preset name required")
      {
        const patch: PresetPatch = {}
        if (input.description !== undefined) patch.description = input.description
        if (input.profiles !== undefined) patch.profiles = input.profiles
        if (input.limits !== undefined) patch.limits = input.limits
        return editRouting(root, input.name, patch, catalog)
      }
    case "delete":
      if (interactive) { needSession(); return wizardDelete(ctx, root, sessionID!, input.name, signal) }
      return deleteRouting(root, input.name, input.confirm === true)
    default: throw new Error("Unknown routing action")
  }
}

export function routingCommandPrompt(args: string) {
  const text = String(args ?? "").trim()
  const words = text ? text.split(/\s+/) : ["list"]
  const action = words[0]
  const name = words[1]
  const known = new Set(["list","show","use","add","edit","delete"])
  if (!known.has(action))
    return `Неизвестная команда MUAGBA routing: ${action}. Доступны: list, show, use, add, edit, delete. Покажи пользователю эту справку.`
  let body: string
  if (action === "list") body = `Вызови muagba_routing с {"action":"list"} и покажи список пресетов: имя, активный, провайдеры, модели по слотам.`
  else if (action === "show") body = `Вызови muagba_routing с {"action":"show"${name ? `,"name":${JSON.stringify(name)}` : ""}} и покажи слоты и модели.`
  else if (action === "use") body = name
    ? `Вызови muagba_routing с {"action":"use","name":${JSON.stringify(name)}} и сообщи прежний и новый активный пресет.`
    : `Вызови muagba_routing с {"action":"use","interactive":true}: форма спросит пресет; затем сообщи активный пресет.`
  else if (action === "add") body = `Вызови muagba_routing с {"action":"add","interactive":true}. Не заполняй поля сам: форма по очереди спросит имя пресета и для каждого из шести слотов провайдера, модель и усилие. После сохранения покажи итог.`
  else if (action === "edit") body = `Вызови muagba_routing с {"action":"edit","interactive":true${name ? `,"name":${JSON.stringify(name)}` : ""}}. Не придумывай изменения: форма спросит, какой слот, модель, усилие, лимиты или описание изменить. После сохранения покажи итог.`
  else body = `Вызови muagba_routing с {"action":"delete","interactive":true${name ? `,"name":${JSON.stringify(name)}` : ""}}. Форма попросит выбрать пресет и подтвердить удаление. Покажи итог.`
  return `MUAGBA routing: ${body}`
}
