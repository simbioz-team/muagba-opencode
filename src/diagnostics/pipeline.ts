import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { checksConfigurationDefinitions } from "../checks/setup.ts";
import { agentDir } from "../config.ts";
import { mechanisms } from "../configuration/general.ts";
import { readProjectConfiguration } from "../configuration/index.ts";
import {
  readOrchestrationSettings,
  effectiveRouting,
} from "../orchestration/configuration.ts";
import { select, kinds, resolvePreset } from "../routing.ts";
import { describeGit, textFile, type Report } from "./pipeline-git.ts";

const version = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;
const names: Record<string, string> = {
  agent_turn_completed: "После ответа агента",
  task_completed: "Готовность задачи",
  merge_to_develop: "До слияния в develop",
  merge_to_main: "До слияния в main",
  scheduled: "По расписанию",
  manual: "Ручной запуск",
};
type Check = {
  severity: string;
  kind?: string;
  timeout: number;
  paths?: string[];
  reuse?: boolean;
};
type Rule = { group: string; scope?: "all" | "affected" };
type Profile = {
  checks: Record<string, Check>;
  groups: Record<string, string[]>;
  workflow: Record<string, Rule>;
  readiness: Record<string, Rule>;
  config: { comparisonBase?: string };
};
export type Fix = {
  event: string;
  field: "scope" | "group";
  value: string;
  description: string;
};
export const workflowPath = ".muagba/checks/workflow.yaml";

export function pipelinePlan(root: string, main = root) {
    const owner = readOrchestrationSettings(main)?.managed ? main : root;
    const settings = readOrchestrationSettings(owner);
    const routing = effectiveRouting(owner, settings);
    const preset = routing && resolvePreset(routing.policy);
    const labels = {
      lookup: "Поиск",
      research: "Исследование",
      design: "Проектирование",
      mechanical: "Простая правка",
      implementation: "Реализация",
      fix: "Исправление",
      diagnosis: "Диагностика",
      review: "Ревью",
      acceptance: "Приёмка",
    };
    const stage = (kind: typeof kinds[number], risk: string[] = []) => ({
      label: labels[kind], agent: select({ kind, risk }, false, settings?.roles).agent,
    });
    return { owner, settings, routing, preset, stage };
}

function roles(root: string, main: string, report: Report) {
  const { lines, notes, details } = report;
  try {
    const { owner, settings, routing, preset, stage } = pipelinePlan(root, main);
    if (!routing) {
      notes.push(
        "Роли недоступны: проверьте .muagba/orchestration/routing.yaml или .opencode/routing.json.",
      );
      lines.push("Нет активного маршрута. Возможные роли по правилам MUAGBA:");
    }
    if (routing) lines.push(`Роли по плану задачи · профиль ${preset.name}`);
    for (const kind of kinds) {
      const { label, agent: normal } = stage(kind);
      const elevated = stage(kind, ["risk"]).agent;
      const line = `  ${label} → ${normal}${normal === elevated ? "" : ` (риск → ${elevated})`}`;
      if (["lookup", "mechanical", "diagnosis", "fix"].includes(kind))
        details.push(line);
      else lines.push(line);
    }
    lines.push(
      `  ↩ Замечания → доработка → ревью · лимит: ${settings?.maxReworkCycles ?? "не задан"}${settings ? " → владелец" : ""}`,
    );
    details.push(
      `Роли: ${routing ? join(owner, routing.source === "yaml" ? ".muagba/orchestration/routing.yaml" : ".opencode/routing.json") : "src/routing.ts"}`,
      `Ревью: .muagba/orchestration/review.yaml · попыток: ${settings?.maxAttempts ?? preset?.preset.limits?.attempts ?? "нет данных"}`,
    );
  } catch {
    lines.push("  ? Вызовы агентов не определены");
    notes.push(
      "Ошибка настроек ролей: сверьте .muagba/manifest.json и .muagba/orchestration/*.yaml. Вызовы не определены.",
    );
  }
}

export function profile(root: string, report: Report) {
  if (mechanisms(root)?.checks === "legacy") {
    report.notes.push(
      ".muagba/config.yaml: mechanisms.checks = legacy. Проверьте состав проверок в .opencode/check.sh.",
    );
    return;
  }
  const result = {} as Profile;
  for (const def of checksConfigurationDefinitions()) {
    const layer = readProjectConfiguration(
      root,
      def.path,
      version,
      [def.schemaVersion],
      def.schema,
    );
    if (!layer) throw new Error();
    const key = def.path.split("/")[1].split(".")[0];
    Object.assign(result, { [key]: layer.value });
    for (const file of new Set(Object.values(layer.sources)))
      report.details.push(`Источник ${key}: ${relative(root, file)}`);
    if (key === "workflow")
      for (const [field, path] of Object.entries(layer.sources))
        report.details.push(`${field} ← ${relative(root, path)}`);
  }
  return result;
}

function checkpoints(data: Profile, report: Report, fixes: Fix[]) {
  const { groups, checks, workflow, readiness } = data;
  const { lines, details, issues } = report;
  const configured = Object.keys(checks).length > 0;
  const valid = (group: string) =>
    Object.hasOwn(groups, group) &&
    groups[group].length > 0 &&
    groups[group].every((id) => Object.hasOwn(checks, id));
  if (!configured)
    report.notes.push(
      ".muagba/checks/checks.yaml: нет команд. Добавьте проверки и назначьте их группам.",
    );
  for (const [group, ids] of Object.entries(groups)) {
    if (!valid(group) && (configured || ids.length))
      issues.push(
        `.muagba/checks/groups.yaml · ${group}: планировщик отклонит профиль — ${
          ids.length
            ? `нет описания ${ids.filter((id) => !Object.hasOwn(checks, id)).join(", ")} в checks.yaml`
            : "добавьте проверки в пустую группу"
        }.`,
      );
  }
  for (const [level, rule] of Object.entries(readiness)) {
    details.push(`Допуск ${level} → ${rule.group}`);
    if (!Object.hasOwn(groups, rule.group))
      issues.push(
        `.muagba/checks/readiness.yaml · ${level}: ${rule.group} отсутствует в groups.yaml. Планировщик отклонит профиль. Укажите существующую группу.`,
      );
  }
  const draw = (event: string, { group, scope }: Rule) => {
    const ids = Object.hasOwn(groups, group) ? groups[group] : [];
    const name = Object.hasOwn(names, event) ? names[event] : "Проектная точка";
    lines.push(
      `◆ ${name} · ${event}`,
      `  ${group} · ${scope === "all" ? "вся группа" : "по изменённым файлам"}`,
    );
    if (event === "agent_turn_completed") lines.push("  Stop / SubagentStop");
    const labels = ids.map((id) =>
      Object.hasOwn(checks, id)
        ? id + (checks[id].severity === "blocking" ? "" : " (отчёт)")
        : `${id} (?)`,
    );
    for (let i = 0; i < labels.length; i += 3)
      lines.push(`  ${labels.slice(i, i + 3).join(" · ")}`);
    if (!Object.hasOwn(groups, group))
      issues.push(
        `${workflowPath} · ${event}: группа ${group} отсутствует в groups.yaml. Планировщик отклонит профиль. Укажите существующую группу.`,
      );
    const expected =
      event === "merge_to_main"
        ? readiness.release?.group
        : event === "merge_to_develop"
          ? readiness.merge?.group
          : undefined;
    if (
      expected &&
      valid(expected) &&
      valid(group) &&
      groups[expected].some((id) => !ids.includes(id)) &&
      Object.hasOwn(readiness, event === "merge_to_main" ? "release" : "merge")
    ) {
      const missing = groups[expected].filter((id) => !ids.includes(id));
      const description = `${event}: в группе ${group} нет проверок из допуска ${expected}: ${missing.join(", ")}. Событие и допуск могут использовать разные наборы.`;
      report.notes.push(`${workflowPath} ↔ readiness.yaml · ${description}`);
      // Never propose dropping an existing check, even a non-blocking one.
      if (valid(expected) && ids.every((id) => groups[expected].includes(id)))
        fixes.push({ event, field: "group", value: expected, description });
    }
    if (
      event === "merge_to_main" &&
      scope === "affected" &&
      valid(group) &&
      ids.some((id) => checks[id].paths?.length)
    ) {
      const description =
        "merge_to_main: выбран scope: affected. Если нужна вся группа независимо от файлов, выберите scope: all. Фактический пропуск не установлен.";
      report.notes.push(`${workflowPath} · ${description}`);
      if (valid(group))
        fixes.push({ event, field: "scope", value: "all", description });
    }
  };
  details.push(`База сравнения: ${data.config.comparisonBase ?? "не задана"}`);
  for (const [id, c] of Object.entries(checks))
    details.push(
      `${id} · ${c.severity} · ${c.timeout} с · повторный зачёт ${c.reuse === false ? "запрещён" : "при совпадении входов"} · масок: ${c.paths?.length ?? 0}`,
    );
  for (const key of ["agent_turn_completed", "task_completed"]) {
    if (key === "task_completed") lines.push("  ↓ завершение задачи");
    if (Object.hasOwn(workflow, key)) draw(key, workflow[key]);
    else
      issues.push(
        `${workflowPath}: отсутствует ${key}. Уточните назначение группы.`,
      );
  }
  lines.push(
    "  ✓ дальше · ✗ блокирующая ошибка ↩ исправить и повторить",
    "",
    "↓ Публикация ветки → запрос на слияние (PR)",
    "Назначения для CI · запуск зависит от workflow",
  );
  for (const key of ["merge_to_develop", "merge_to_main"]) {
    if (key === "merge_to_main") lines.push("  ↓ подготовка выпуска");
    if (Object.hasOwn(workflow, key)) draw(key, workflow[key]);
    else
      issues.push(
        `${workflowPath}: отсутствует ${key}. Проверьте вызов из CI.`,
      );
  }
  const other = Object.entries(workflow).filter(
    ([id]) =>
      ![
        "agent_turn_completed",
        "task_completed",
        "merge_to_develop",
        "merge_to_main",
      ].includes(id),
  );
  if (other.length) lines.push("", "Другие точки · вне последовательности");
  for (const [id, rule] of other) draw(id, rule);
}

// A legacy shell file is evidence of possible targets only. Never echo arbitrary arguments.
function legacyTargets(script: string) {
  const targets = new Set<string>();
  for (const raw of script.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const dir = line.match(/^run_in\s+([\w./-]+)\s/)?.[1];
    const tool = line.match(
      /\b(ruff (?:check|format)|pytest|mypy|unittest|eslint|prettier|tsc|vitest|playwright|typecheck|shellcheck|go test|cargo test)\b/,
    )?.[1];
    const target = line.match(
      /^(?:run\s+)?(?:make|just|npm run|run_target|heavy_target)\s+["']?([\w][\w:.-]*)/,
    )?.[1];
    const checker = line.match(/(?:^|\/)(check[-_][\w.-]+\.py)\b/)?.[1];
    const name = tool ?? checker ?? target;
    if (name) targets.add((dir ? `${dir}: ` : "") + name);
  }
  const names = [...targets];
  const rows: string[] = [];
  for (let i = 0; i < names.length; i += 3)
    rows.push("  " + names.slice(i, i + 3).join(" · "));
  return rows;
}

export function localPipeline(root: string, main = root) {
  const report: Report = {
    lines: ["ЛОКАЛЬНО · план, не история запусков"],
    issues: [],
    notes: [],
    details: [],
  };
  const fixes: Fix[] = [];
  roles(root, main, report);
  try {
    const path = relative(root, join(agentDir(root), "check.sh"));
    const launcher = textFile(root, path);
    const linked = launcher
      ?.split("\n")
      .some((line) =>
        /^\s*exec\s+(?:[\w./-]+\/)?python[0-9.]*\s+(?:-B\s+)?-m\s+src\.checks\.(entry|workflow)\b/.test(
          line,
        ),
      );
    if (!linked) {
      report.notes.push(
        `${launcher ? path : ".opencode/check.sh"}: ${launcher ? "собственный скрипт" : "файл отсутствует"}. Подключение профиля не подтверждено.`,
      );
      if (launcher) {
        const labels = legacyTargets(launcher);
        report.lines.push(
          `◆ ${path} · ${launcher.includes("MUAGBA_GATE_EVENT") ? "обработчик событий" : "проектный скрипт"}`,
          "  Возможные проверки по тексту скрипта:",
          ...(labels.length ? labels : ["  ? Названия не определены"]),
          "  ? Ветвления скрипта требуют ручной сверки.",
        );
      }
    }
    if (!existsSync(join(root, ".muagba/manifest.json"))) {
      report.notes.push(
        ".muagba/manifest.json: профиль YAML не установлен. Проверьте проектный скрипт перед миграцией.",
      );
      return { report, fixes };
    }
    const data = profile(root, report);
    if (data) checkpoints(data, report, fixes);
    if (!linked) report.notes.push(...report.issues.splice(0));
    if (!linked || report.issues.length) fixes.length = 0;
  } catch (e) {
    const file = String(e).match(
      /(?:\.muagba\/)?(?:defaults\/)?(?:checks\/)?[\w-]+\.(?:yaml|json)/,
    )?.[0];
    const reason = String(e).match(
      /MUAGBA [\d.]+ несовместима с конфигурацией [\d.]+/,
    )?.[0];
    report.notes.push(
      `Не удалось загрузить проверки: ${file ?? ".muagba/manifest.json"}. ${reason ?? "Сверьте версии, YAML и .muagba/defaults/checks/ с манифестом."}`,
    );
    fixes.length = 0;
  }
  return { report, fixes };
}

export async function renderPipeline(
  root: string,
  main: string,
  mode: string,
  lookup?: Parameters<typeof describeGit>[2],
) {
  const { report, fixes } = localPipeline(root, main);
  await describeGit(root, report, lookup);
  const lines = [
    ...(mode === "audit" ? [] : ["```text", ...report.lines, "```"]),
    ...(mode === "details"
      ? ["", "Источники и условия", ...report.details]
      : []),
    "",
    "Проблемы и рекомендации",
    "Подтверждённые проблемы",
    ...report.issues.map((s, i) => `${i + 1}. ${s}`),
    ...(!report.issues.length ? ["Нет подтверждённых проблем."] : []),
    ...(report.notes.length
      ? [
          "",
          "Ограничения проверки и варианты настройки",
          ...report.notes.map((s) => `• ${s}`),
        ]
      : []),
    "",
    "Что определяет код MUAGBA",
    "• src/gate.ts: проверяются основной агент и дочерние исполнители с правом записи. В штатном профиле src/checks/entry.py и workflow.py связывают Stop/SubagentStop с YAML. Это адаптер, а не дублирование состава проверок.",
    "• src/routing.ts: усиление роли при риске — ограничение безопасности. Если проект должен менять этот выбор, правило следует вынести в конфигурацию (§3.3).",
    "• Фиксированные merge_to_develop и merge_to_main в src/checks/plan.py ограничивают настройку веток. Сверьте соответствие в .github/workflows/ (§3.2).",
    fixes.length
      ? `Доступно необязательных изменений: ${fixes.length}. /muagba-pipeline fix · ${join(root, workflowPath)}`
      : "Автоматических исправлений нет.",
  ];
  return lines
    .map((line) =>
      line === "```text" || line === "```"
        ? line
        : line.replace(/[\p{Cc}\p{Cf}`]/gu, " "),
    )
    .join("\n");
}
