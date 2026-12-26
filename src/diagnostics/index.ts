import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  branchError,
  consistencyErrors,
  loadRules,
  matchBranch,
  matchWorktree,
} from "../branches.ts";
import { agentDir, guardsOff } from "../config.ts";
import { readProjectManifest } from "../configuration/index.ts";
import { readPermissionRules } from "../permissions-config.ts";
import { checkCommand, loadPolicy, projectRoot } from "../permissions.ts";
import {
  parseProjectPermissions,
  permissionsFile,
  projectEffect,
  readPolicyFile,
} from "../project-permissions.ts";
import {
  kinds,
  modelName,
  normalizeRoutingPolicy,
  route,
  type CatalogModel,
} from "../routing.ts";
import { inspectGit } from "./git.ts";
import { identify, identityMatches, type Identity } from "./identity.ts";
import { runIsolatedCheck, registeredGateResult } from "./isolated-check.ts";
import {
  generalConfigurationFile,
  readGeneralConfiguration,
} from "./configuration.ts";

export { inspectGit } from "./git.ts";
export { identify, identityReport, runningPackageRoot } from "./identity.ts";
export { readGeneralConfiguration } from "./configuration.ts";
export const subsystems = [
  "configuration",
  "permissions",
  "orchestration",
  "checks",
  "git",
  "integrations",
] as const;
export type Subsystem = (typeof subsystems)[number];
type Status = "ok" | "not_applicable" | "unavailable" | "denied" | "defect";
type Effect = "allow" | "ask" | "deny";
type Result = {
  subsystem: Subsystem;
  check: string;
  status: Status;
  reason: string;
  remedy: string;
  file?: string;
  details?: object;
};
type Probe = Omit<Result, "subsystem">;
type PermissionCase = {
  tool: string;
  command?: string;
  role?: string;
  expected: Effect;
  observed?: Effect;
};
type Evidence = {
  identity?: Identity;
  permissionCases?: PermissionCase[];
  models?: CatalogModel[];
  roles?: string[];
  integrations?: Record<string, unknown>;
};
export type DiagnosticOptions = {
  subsystem?: Subsystem;
  evidence?: Evidence;
  runChecksInCopy?: boolean;
  checkBase?: string;
  profile?: string;
};
type Context = DiagnosticOptions & {
  root: string;
  version: string;
  identity?: Identity;
};

const readPackage = (path: string) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const statusFor = (error: unknown): Status =>
  ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "")
    ? "denied"
    : ["EIO", "EBUSY", "EMFILE", "ENFILE", "ETIMEDOUT"].includes(
          (error as NodeJS.ErrnoException)?.code ?? "",
        )
      ? "unavailable"
      : "defect";

function probe(
  check: string,
  status: Status,
  reason: string,
  remedy = "",
  file?: string,
  details?: object,
): Probe {
  return {
    check,
    status,
    reason,
    remedy,
    ...(file ? { file } : {}),
    ...(details ? { details } : {}),
  };
}

function configuration({ root, version }: Context): Probe[] {
  const manifestFile = join(root, ".muagba/manifest.json");
  const repair =
    "Сверьте манифест и базовые файлы с Git; не перезаписывайте проектные переопределения.";
  let manifest;
  try {
    manifest = readProjectManifest(root);
  } catch (error) {
    return [
      probe("manifest", statusFor(error), message(error), repair, manifestFile),
    ];
  }
  if (!manifest) {
    if (
      existsSync(join(root, ".muagba/config.yaml")) ||
      existsSync(join(root, ".muagba/defaults"))
    )
      return [
        probe(
          "manifest",
          "defect",
          "Есть файлы нового формата, но нет манифеста.",
          repair,
          manifestFile,
        ),
      ];
    return [
      probe(
        "manifest",
        "not_applicable",
        "Проект не подключил конфигурацию .muagba; старый формат допустим.",
        "",
        manifestFile,
      ),
    ];
  }
  const checks = [
    probe(
      "manifest",
      "ok",
      "Манифест и контрольные суммы базы проверены.",
      "",
      manifestFile,
      {
        configuredVersion: manifest.muagbaVersion,
        schemaVersions: manifest.schemaVersions,
      },
    ),
  ];
  const file = join(root, ".muagba", generalConfigurationFile);
  try {
    const resolved = readGeneralConfiguration(root, version);
    if (!resolved) throw new Error("Манифест исчез во время проверки.");
    const reference = readFileSync(file, "utf8").match(
      /^\s*#\s*Базовые настройки:\s*(\S+)\s*$/m,
    )?.[1];
    if (
      !reference ||
      isAbsolute(reference) ||
      resolve(dirname(file), reference) !==
        join(root, ".muagba/defaults/config.yaml")
    )
      throw new Error(
        `${file}: нет рабочей ссылки на локальную базовую конфигурацию`,
      );
    checks.push(
      probe(
        "config.yaml",
        "ok",
        "Проверены совместимость, схема и источники эффективных значений.",
        "",
        file,
        {
          sources: resolved.sources,
        },
      ),
    );
  } catch (error) {
    checks.push(
      probe(
        "config.yaml",
        statusFor(error),
        message(error),
        "Исправьте указанный параметр или следуйте инструкции миграции версии.",
        file,
      ),
    );
  }
  for (const name of Object.keys(manifest.schemaVersions).filter(
    (name) => name !== "config.yaml",
  )) {
    checks.push(
      probe(
        name,
        "unavailable",
        "Для этой схемы в диагностике нет валидатора.",
        "Выполните диагностику владельца схемы.",
        manifestFile,
      ),
    );
  }
  return checks;
}

function permissions({ root, evidence }: Context): Probe[] {
  const main = projectRoot(root);
  const file = join(main, permissionsFile);
  const repair =
    "Исправьте политику в её источнике; не меняйте полномочия для обхода отказа.";
  const disabled = guardsOff(root) || guardsOff(main);
  const checks: Probe[] = disabled
    ? [
        probe(
          "project-policy",
          "defect",
          "Защита MUAGBA отключена.",
          "Сверьте переключатель защиты с владельцем.",
        ),
      ]
    : [];
  const configFiles = [
    join(root, "opencode.jsonc"),
    join(root, "opencode.json"),
    join(root, ".opencode/opencode.jsonc"),
    join(root, ".opencode/opencode.json"),
  ];
  for (const config of configFiles) {
    if (!existsSync(config)) continue;
    try {
      const rules = readPermissionRules(readFileSync(config, "utf8"));
      if (rules)
        checks.push(
          probe(
            "opencode-rules",
            "ok",
            `Проверена структура правил (${rules.length}).`,
            "",
            config,
          ),
        );
    } catch (error) {
      checks.push(
        probe(
          "opencode-rules",
          statusFor(error),
          message(error),
          repair,
          config,
        ),
      );
    }
  }
  try {
    const raw = disabled ? undefined : readPolicyFile(file);
    const v2 = parseProjectPermissions(raw);
    const v1 = v2 || disabled ? undefined : loadPolicy(main);
    if (!v1 && !v2) {
      if (!disabled)
        checks.push(
          probe(
            "project-policy",
            "not_applicable",
            "Дополнительная проектная политика MUAGBA не подключена.",
            "",
            file,
          ),
        );
      if (
        !evidence?.permissionCases?.length &&
        checks.some((check) => check.check === "opencode-rules")
      )
        checks.push(
          probe(
            "controls",
            "unavailable",
            "Автономно не получены решения OpenCode.",
            "Выполните контрольные операции в изолированной сессии.",
          ),
        );
    } else
      checks.push(
        probe(
          "project-policy",
          "ok",
          `Прочитана проектная политика v${v2 ? 2 : 1}.`,
          "",
          file,
        ),
      );
    if ((v1 || v2) && !evidence?.permissionCases?.length)
      checks.push(
        probe(
          "controls",
          "unavailable",
          "Не заданы контрольные решения.",
          "Передайте permissionCases; отдельно проверьте итоговое решение OpenCode.",
          file,
        ),
      );
    for (const [i, control] of (evidence?.permissionCases ?? []).entries()) {
      const check = `control-${i + 1}`;
      const { tool, command, role, expected, observed } = control ?? {};
      const effects = ["allow", "ask", "deny"];
      if (
        typeof tool !== "string" ||
        !tool ||
        !effects.includes(expected) ||
        (observed !== undefined && !effects.includes(observed)) ||
        (command !== undefined && typeof command !== "string") ||
        (role !== undefined && typeof role !== "string")
      ) {
        checks.push(
          probe(
            check,
            "defect",
            "Некорректное описание контрольной операции.",
            "Укажите tool, ожидаемое решение и при необходимости command/role.",
          ),
        );
        continue;
      }
      const runtime =
        observed === undefined
          ? "unavailable"
          : observed === expected
            ? "ok"
            : observed === "deny"
              ? "denied"
              : "defect";
      checks.push(
        probe(
          `${check}-runtime`,
          runtime,
          observed === undefined
            ? "Не предоставлено фактическое решение OpenCode."
            : "Сверено фактическое решение OpenCode.",
          runtime === "ok" ? "" : "Проверьте операцию в изолированной сессии.",
          undefined,
          { observed, expected },
        ),
      );
      if (!v1 && !v2) continue;
      if (!v2 && (!v1 || tool !== "shell" || !command || !role)) {
        checks.push(
          probe(
            check,
            "unavailable",
            "В политике v1 автономно проверяется допуск штатной команды по роли.",
            "Укажите роль и штатную shell-команду или проверьте в OpenCode.",
            file,
          ),
        );
        continue;
      }
      // V1 exposes the launcher grant, not the overall OpenCode decision.
      if (!v2 && expected !== "allow") {
        checks.push(
          probe(
            check,
            "unavailable",
            "Проверка допуска v1 не различает отказ и запрос подтверждения.",
            "Проверьте итоговое решение в OpenCode.",
            file,
          ),
        );
        continue;
      }
      const decision = v2
        ? projectEffect(v2, tool, command)
        : checkCommand(v1!, role!, command!, main, root)
          ? "allow"
          : "not_granted";
      const status =
        decision === expected
          ? "ok"
          : decision === "deny"
            ? "denied"
            : "defect";
      checks.push(
        probe(
          check,
          status,
          decision === expected
            ? "Контрольное решение совпало."
            : "Решение не соответствует ожидаемому.",
          status === "ok" ? "" : repair,
          file,
          {
            decision,
            expected,
            scope: v2 ? "project-policy" : "launcher-grant",
          },
        ),
      );
    }
  } catch (error) {
    checks.push(
      probe("project-policy", statusFor(error), message(error), repair, file),
    );
  }
  return checks;
}

function orchestration({ root, evidence }: Context): Probe[] {
  const file = join(root, ".opencode/routing.json");
  const repair = "Сверьте активный пресет, модели и роли в OpenCode.";
  if (!existsSync(file))
    return [
      probe(
        "routing",
        "not_applicable",
        "Проектная маршрутизация не настроена.",
        "",
        file,
      ),
    ];
  try {
    const policy = normalizeRoutingPolicy(
      JSON.parse(readFileSync(file, "utf8")),
    );
    if (!policy) throw new Error("Отсутствует политика маршрутизации.");
    if (!evidence?.models || !evidence.roles)
      return [
        probe(
          "routing",
          "unavailable",
          "Политика прочитана, но не предоставлены каталог моделей и список активных ролей.",
          repair,
          file,
        ),
      ];
    const routes = kinds
      .flatMap((kind) => [
        { kind, risk: [] },
        { kind, risk: ["diagnostic"] },
        { kind, risk: [], complexity: "high" as const },
      ])
      .map((work) => {
        const selection = route(policy, evidence.models!, work);
        if (!evidence.roles!.includes(selection.agent))
          throw new Error(`Нет активной роли ${selection.agent}.`);
        return {
          kind: work.kind,
          high: !!(work.risk.length || work.complexity),
          role: selection.agent,
          model: modelName(selection.model),
        };
      });
    return [
      probe(
        "routing",
        "ok",
        "Контрольные маршруты разрешаются по предоставленному каталогу и ролям.",
        "",
        file,
        { routes },
      ),
    ];
  } catch (error) {
    return [probe("routing", statusFor(error), message(error), repair, file)];
  }
}

async function checks({
  root,
  runChecksInCopy,
  checkBase,
}: Context): Promise<Probe[]> {
  const file = join(agentDir(root), "check.sh");
  const repair =
    "Укажите полный SHA проверенной базы (--check-base) и запустите штатную быструю проверку в доверенной копии.";
  try {
    const script = lstatSync(file, { throwIfNoEntry: false });
    if (!script) {
      if (
        file !== join(root, ".claude/check.sh") &&
        existsSync(join(root, ".claude/check.sh"))
      )
        return [
          probe(
            "launcher",
            "defect",
            "Каталог .opencode скрывает прежний лаунчер .claude/check.sh.",
            "Сохраните действующую быструю проверку в .opencode/check.sh; согласуйте любое изменение её состава.",
            file,
          ),
        ];
      return [
        probe(
          "launcher",
          "not_applicable",
          "Штатная команда проекта не подключена.",
          "",
          file,
        ),
      ];
    }
    if (!script.isFile() || realpathSync(file) !== file)
      return [
        probe(
          "launcher",
          "defect",
          "Путь не указывает на обычный локальный файл.",
          "Сверьте путь лаунчера.",
          file,
        ),
      ];
    const report = [
      probe("launcher", "ok", "Найден штатный лаунчер SubagentStop.", "", file),
    ];
    let git;
    try {
      git = inspectGit(root);
    } catch {
      report.push(
        probe(
          "registration",
          "unavailable",
          "Не удалось определить точную ревизию проверки.",
          "Проверьте состояние Git.",
          file,
        ),
      );
    }
    if (git) {
      const registeredAt = registeredGateResult(git);
      report.push(
        typeof registeredAt === "number" && registeredAt > 0
          ? probe(
              "registration",
              "ok",
              "Гейт зарегистрировал успешный результат для чистого состояния.",
              "",
              file,
              { revision: git.revision, registeredAt },
            )
          : probe(
              "registration",
              runChecksInCopy ? "not_applicable" : "unavailable",
              "Гейт не зарегистрировал подтверждённый результат для этого состояния; автономный запуск не обновляет кэш допуска.",
              repair,
              file,
            ),
      );
    }
    if (!runChecksInCopy) {
      report.push(
        probe(
          "execution",
          "unavailable",
          "Команда намеренно не запускалась.",
          repair,
          file,
        ),
      );
      return report;
    }
    if (!git || git.top !== root || git.dirty) {
      report.push(
        probe(
          "execution",
          "unavailable",
          "Для запуска нужна зафиксированная чистая ревизия проекта; локальные изменения не копируются.",
          repair,
          file,
        ),
      );
      return report;
    }
    if (!checkBase) {
      report.push(
        probe(
          "execution",
          "unavailable",
          "Не задана явная база области проверки.",
          repair,
          file,
        ),
      );
      return report;
    }
    const startedAt = new Date().toISOString();
    const result = await runIsolatedCheck(root, git.revision, checkBase);
    const status = result.unavailable
      ? "unavailable"
      : result.code === 0
        ? "ok"
        : "defect";
    const reason =
      result.unavailable ?? `Команда завершилась с кодом ${result.code}.`;
    report.push(
      probe("execution", status, reason, status === "ok" ? "" : repair, file, {
        recordedIn: "diagnostic-report",
        revision: git.revision,
        base: checkBase,
        dirty: git.dirty,
        event: "SubagentStop",
        startedAt,
        durationMs: result.durationMs,
        code: result.code,
        changedFiles: result.changedFiles,
        statePreserved: result.statePreserved,
      }),
    );
    return report;
  } catch (error) {
    return [probe("launcher", statusFor(error), message(error), repair, file)];
  }
}

function git({ root }: Context): Probe[] {
  const file = join(root, ".opencode/branch-rules.json");
  if (!existsSync(file))
    return [
      probe(
        "rules",
        "not_applicable",
        "Проектные правила Git не подключены.",
        "",
        file,
      ),
    ];
  const repair =
    "Сверьте настройки веток и рабочее дерево; не переименовывайте их автоматически.";
  try {
    const loaded = loadRules(root);
    const errors = consistencyErrors(loaded.rules);
    if (errors.length)
      return [probe("rules", "defect", errors.join("; "), repair, file)];
    let worktree;
    try {
      worktree = inspectGit(root);
    } catch {
      return [
        probe(
          "worktree",
          "unavailable",
          "Не удалось прочитать состояние Git.",
          repair,
          file,
        ),
      ];
    }
    if (worktree.top !== root || !worktree.branch)
      return [
        probe(
          "worktree",
          "unavailable",
          "Нужны корень рабочего дерева и именованная ветка.",
          repair,
          file,
        ),
      ];
    if (!matchBranch(loaded.rules, worktree.branch).ok)
      return [
        probe(
          "worktree",
          "defect",
          branchError(loaded, worktree.branch),
          repair,
          file,
        ),
      ];
    if (
      worktree.directory !== worktree.common &&
      !matchWorktree(loaded.rules, root).ok
    )
      return [
        probe(
          "worktree",
          "defect",
          "Имя связанного рабочего дерева не соответствует правилам.",
          repair,
          file,
          { directory: basename(root) },
        ),
      ];
    return [
      probe(
        "worktree",
        "ok",
        "Ветка и дерево согласованы с проектными правилами.",
        "",
        file,
        { branch: worktree.branch, revision: worktree.revision },
      ),
    ];
  } catch (error) {
    return [probe("rules", statusFor(error), message(error), repair, file)];
  }
}

function integrations({ evidence, identity }: Context): Probe[] {
  const statuses = evidence?.integrations;
  if (!statuses || !identity)
    return [
      probe(
        "connections",
        "unavailable",
        "Не предоставлено состояние интеграций из OpenCode.",
        "Перенесите статусы из изолированной сессии, не передавая секреты.",
      ),
    ];
  if (!Object.keys(statuses).length && !identity.mcp.length)
    return [
      probe(
        "connections",
        "not_applicable",
        "В предоставленном состоянии нет настроенных подключений.",
      ),
    ];
  return [...new Set([...identity.mcp, ...Object.keys(statuses)])]
    .sort()
    .map((name) => {
      if (!identity.mcp.includes(name))
        return probe(
          name,
          "unavailable",
          "Подключение не найдено в привязанных источниках этого проекта.",
          "Сверьте Location и конфигурацию сервера.",
        );
      const value = Object.hasOwn(statuses, name) ? statuses[name] : undefined;
      switch (value) {
        case "connected":
          return probe(
            name,
            "ok",
            "Подключение доступно по предоставленному состоянию.",
          );
        case "disabled":
          return probe(name, "not_applicable", "Подключение отключено.");
        case "denied":
        case "needs_auth":
          return probe(
            name,
            "denied",
            "Доступ не предоставлен.",
            "Проверьте разрешения или аутентификацию без повышения полномочий.",
          );
        case "failed":
          return probe(
            name,
            "defect",
            "Подключение сообщило об ошибке.",
            "Проверьте настройки и журнал подключения.",
          );
        default:
          return probe(
            name,
            "unavailable",
            "Нет подтверждённого результата подключения.",
            "Получите статус и выполните разрешённую контрольную операцию.",
          );
      }
    });
}

export async function diagnose(
  project: string,
  options: DiagnosticOptions = {},
) {
  const root = realpathSync(project);
  if (!lstatSync(root).isDirectory())
    throw new Error("Требуется каталог проекта.");
  const { version } = readPackage("../../package.json") as { version: string };
  let identity: Identity | undefined;
  let evidence: Evidence | undefined;
  function verifiedIdentity() {
    try {
      const current = identify(root, { profile: options.profile });
      if (identityMatches(options.evidence?.identity, current)) return current;
    } catch {
      // These observations cannot be tied to a known source and state.
    }
  }
  if (options.evidence) {
    identity = verifiedIdentity();
    if (identity) evidence = options.evidence;
  }
  const runners = {
    configuration,
    permissions,
    orchestration,
    checks,
    git,
    integrations,
  };
  const selected = options.subsystem ? [options.subsystem] : subsystems;
  const runtimeSubsystem = (subsystem: Subsystem) =>
    ["permissions", "orchestration", "integrations"].includes(subsystem);
  async function collect(subsystem: Subsystem) {
    const results: Result[] = (
      await runners[subsystem]({
        ...options,
        evidence,
        identity,
        root,
        version,
      })
    ).map((result) => ({ subsystem, ...result }));
    if (options.evidence && !evidence && runtimeSubsystem(subsystem)) {
      results.push({
        subsystem,
        ...probe(
          "evidence",
          "unavailable",
          "Наблюдения не относятся к текущему проекту, пакету или состоянию.",
          "Заново получите идентификатор и наблюдения в одной изолированной Location.",
        ),
      });
    }
    return results;
  }
  const bySubsystem = new Map<Subsystem, Result[]>();
  for (const subsystem of selected)
    bySubsystem.set(subsystem, await collect(subsystem));
  if (evidence && !verifiedIdentity()) {
    identity = evidence = undefined;
    for (const subsystem of selected.filter(runtimeSubsystem))
      bySubsystem.set(subsystem, await collect(subsystem));
  }
  const results = [...bySubsystem.values()].flat();
  const priority: Status[] = [
    "defect",
    "denied",
    "unavailable",
    "ok",
    "not_applicable",
  ];
  const status =
    priority.find((status) =>
      results.some((result) => result.status === status),
    ) ?? "unavailable";
  return { version, project: root, status, results };
}
