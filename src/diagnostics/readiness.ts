import { existsSync, lstatSync, readdirSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { loadLayers } from "../permissions/layers.ts";
import { join, relative } from "node:path";
import { checksConfigurationDefinitions } from "../checks/setup.ts";
import { generalConfiguration } from "../configuration/general.ts";
import {
  readProjectConfiguration,
  readProjectManifest,
} from "../configuration/index.ts";
import { orchestrationDefinitions } from "../orchestration/configuration.ts";
import { pipelinePlan } from "./pipeline.ts";
import pkg from "../../package.json" with { type: "json" };
import { diagnosticGit } from "./git.ts";
import { reproduction } from "./reproduction.ts";
import { textFile } from "./pipeline-git.ts";
import { loadRules, matchBranch, consistencyErrors } from "../branches.ts";

// Values and precedence belong to the readers. Never echo commands, environment,
// connection settings, permissions, model credentials or parser exceptions.
export type Finding = {
  operation: string;
  source: string;
  required: boolean;
  state: "ok" | "defect" | "unavailable" | "denied" | "not_applicable";
  detail: string;
};
export function inventory(root: string, main = root) {
  const rows: string[] = [];
  const owner = (() => {
    try {
      return pipelinePlan(root, main).owner;
    } catch {
      return main;
    }
  })();
  for (const def of [
    generalConfiguration,
    ...checksConfigurationDefinitions(),
    ...orchestrationDefinitions(),
  ]) {
    const base = def.path.startsWith("orchestration/") ? owner : root;
    const file = ".muagba/" + def.path;
    rows.push(`${file} · ${def.description}`);
    try {
      const registered = Object.hasOwn(
        readProjectManifest(base)?.schemaVersions ?? {},
        def.path,
      );
      if (!registered) {
        rows.push(`${file}: нет зарегистрированного профиля`);
        continue;
      }
      const layer = readProjectConfiguration(
        base,
        def.path,
        pkg.version,
        [def.schemaVersion],
        def.schema,
      );
      if (!layer) {
        rows.push(`${file}: нет зарегистрированного профиля`);
        continue;
      }
      const keys = Object.entries(layer.sources);
      if (!keys.length) rows.push(`${file}: нет явных значений`);
      for (const [key, path] of keys) {
        const parts = key
          .split("/")
          .slice(1)
          .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
        const value = parts.reduce<unknown>(
          (x, k) =>
            x && typeof x === "object" ? Reflect.get(x, k) : undefined,
          layer.value,
        );
        const show =
          !parts.includes("inputs") &&
          (typeof value === "boolean" ||
            typeof value === "number" ||
            ([
              "severity",
              "scope",
              "group",
              "detail",
              "permissions",
              "orchestration",
              "checks",
              "kind",
              "normalRole",
            ].includes(parts.at(-1)!) &&
              typeof value === "string"));
        const label = key.includes("/inputs/")
          ? key.split("/inputs/")[0] + "/inputs"
          : key;
        rows.push(
          `${def.path} ${label} = ${show ? String(value) : Array.isArray(value) ? `элементов: ${value.length}` : "задано"} ← ${relative(base, path)}`,
        );
      }
    } catch {
      rows.push(`${file}: проверьте схему, версию и манифест`);
    }
  }
  for (const [dir, files] of [
    [
      root,
      [
        "opencode.jsonc",
        "opencode.json",
        "AGENTS.md",
        ".opencode/invariants.md",
        ".mcp.json",
        ".opencode/opencode.json",
        ".opencode/opencode.jsonc",
        ".opencode/land",
        ".opencode/push-branch",
        ".opencode/pair-rules.txt",
        "scripts/git-publication.json",
        ".muagba/.gitignore",
        ".opencode/muagba-root",
        ".opencode/muagba-sync.json",
        ".opencode/plugin-root",
        ".opencode/guards",
        ".opencode/settings.local.json",
        ".opencode/autonomy-commands.txt",
        ".opencode/check-codes.py",
        ".opencode/check-frames.py",
        ".opencode/check-run.sh",
        ".opencode/full-check",
        ".opencode/heavy-slot",
        ".opencode/night-switch",
        ".opencode/opencode-night",
        "night/base.json",
        ".env.example",
        ".opencode/setup.json",
        ".opencode/branch-rules.json",
        ".opencode/protected-paths.txt",
        ".opencode/check.sh",
        ".opencode/worktree-setup",
        ".worktreeinclude",
        ".github/workflows/ci.yml",
        ".github/workflows/version.yml",
        ".opencode/night/settings.json",
        ".opencode/night/approved.json",
        ".opencode/doc-config.json",
        ".opencode/response-codes.json",
        ".opencode/heavy-commands",
        ".opencode/routing.json",
        ".muagba/manifest.json",
        ".gitignore",
        "docs/constitution.md",
        "docs/workflow.md",
        "docs/definition-of-done.md",
        "docs/tech-stack.md",
        "docs/structure.md",
      ],
    ],
    [
      main,
      [
        ".muagba/local/usage.yaml",
        ".muagba/local/permissions.yaml",
        ".opencode/permissions.json",
        ".opencode/protected_path.json",
        ...["base", "day", "night", "audit"].map(
          (k) => `.muagba/permissions/${k}.yaml`,
        ),
      ],
    ],
  ] as const) {
    for (const f of files)
      rows.push(
        `${f}: ${existsSync(join(dir, f)) ? "есть" : "нет"}${dir === root ? "" : " (основное дерево)"}`,
      );
  }
  for (const [base, path, pattern] of [
    [root, "agents", /^[^/]+\.md$/],
    [root, ".opencode/agents", /^[^/]+\.md$/],
    [root, ".opencode/skills", /^run-[^/]+\/SKILL\.md$/],
    [main, ".opencode/mcp-permissions", /^[^/]+\/opencode\.jsonc$/],
    [main, ".muagba/defaults/permissions", /\.yaml$/],
    [main, ".muagba/permissions/roles", /^[^/]+\.yaml$/],
    [main, ".muagba/permissions/mcp", /^[^/]+\.yaml$/],
    [main, ".muagba/permissions/plugins", /^[^/]+\.yaml$/],
  ] as const) {
    try {
      let dir = base;
      for (const part of path.split("/")) {
        dir = join(dir, part);
        if (!lstatSync(dir).isDirectory()) throw new Error();
      }
      const entries = readdirSync(dir, {
        recursive: true,
        withFileTypes: true,
      });
      const count = entries.filter(
        (entry) =>
          entry.isFile() &&
          pattern.test(relative(dir, join(entry.parentPath, entry.name))),
      ).length;
      rows.push(`${path}: файлов ${count}`);
    } catch {
      rows.push(`${path}: нет данных`);
    }
  }
  try {
    const { settings, routing } = pipelinePlan(root, main);
    rows.push(
      `Маршрут: ${routing?.source ?? "не задан"}; лимиты из профиля: ${JSON.stringify(settings?.parallelism ?? {})}`,
    );
    if (settings)
      rows.push(
        `Оркестрация · максимум шагов: ${settings.maxPlanSteps}, доработок: ${settings.maxReworkCycles}, попыток: ${settings.maxAttempts ?? "из пресета или базовое"}, повторный зачёт: ${settings.reuseVerifiedEvidence ? "включён" : "отключён"}`,
      );
    for (const [kind, role] of Object.entries(settings?.roles ?? {}))
      rows.push(`Роль ${kind}: ${role} · настройки оркестрации`);
  } catch {
    rows.push("Проверьте настройки оркестрации");
  }
  return [
    "Настройки · наличие файла не подтверждает работоспособность",
    "Для запуска проверок сверьте checks, для назначения агентов — orchestration. Меняйте значения в проектном слое, сохраняя базовые файлы.",
    "Права, тарифы, Narta и доступ к внешним системам проверяются отдельно в Wizard. Секреты и команды скрыты.",
    ...new Set(rows),
  ]
    .map((s) => s.replace(/[\p{Cc}\p{Cf}`]/gu, " "))
    .join("\n");
}

import { localPipeline, profile } from "./pipeline.ts";
import { mechanisms } from "../configuration/general.ts";
import { route, kinds, type CatalogModel } from "../routing.ts";

export function assess(facts: Finding[]) {
  const active = facts.filter((f) => f.state !== "not_applicable");
  if (active.some((f) => f.required && f.state === "defect"))
    return "Заблокировано";
  if (!active.length || active.some((f) => f.required && f.state !== "ok"))
    return "Недостаточно данных";
  return active.some((f) => f.state !== "ok")
    ? "Есть рекомендации"
    : "Условия выполнены";
}
export function readiness(
  root: string,
  main = root,
  models?: CatalogModel[],
  quick = false,
  activeRoles?: string[],
) {
  const facts: Finding[] = [];
  const add = (
    operation: string,
    source: string,
    state: Finding["state"],
    detail: string,
    required = true,
  ) => facts.push({ operation, source, state, detail, required });
  const local = "Обычная работа";
  add(local, "MUAGBA", "ok", "Можно обсуждать проект и готовить документы.");
  const tree = "Ветки и рабочие деревья";
  const delivery = "Публикация";
  try {
    diagnosticGit(root, "rev-parse", "--show-toplevel");
    try {
      diagnosticGit(root, "rev-parse", "--verify", "HEAD");
      add(tree, "Git", "ok", "Есть базовый коммит.");
    } catch {
      add(
        tree,
        "Git",
        "unavailable",
        "Для создания дерева нужна доступная базовая ревизия.",
      );
    }
    try {
      textFile(root, ".opencode/branch-rules.json");
      const { rules, fromProject } = loadRules(root);
      const branch = diagnosticGit(root, "branch", "--show-current");
      const source = fromProject
        ? ".opencode/branch-rules.json"
        : "Шаблон MUAGBA";
      if (!fromProject)
        add(
          tree,
          source,
          "defect",
          "Согласуйте правила веток проекта. Шаблон не включает проектную поставку.",
          false,
        );
      if (consistencyErrors(rules).length)
        add(tree, source, "defect", "Согласуйте шаблоны веток и деревьев.");
      if (!branch)
        add(
          tree,
          "Git",
          "unavailable",
          "HEAD без имени ветки. Уточните исходную ветку.",
        );
      else if (!matchBranch(rules, branch).ok)
        add(
          tree,
          source,
          "defect",
          "Имя текущей ветки вне шаблонов. Сверьте правила.",
          fromProject,
        );
      if (!fromProject || !rules.delivery)
        add(
          delivery,
          source,
          "defect",
          "Настройте delivery для автоматической поставки.",
        );
      const remote = fromProject
        ? (rules.delivery?.remote ?? "origin")
        : "origin";
      const configured = diagnosticGit(root, "remote")
        .split("\n")
        .includes(remote);
      add(
        delivery,
        "Git remote",
        configured ? "ok" : "defect",
        configured
          ? "Удалённый репозиторий указан."
          : "Добавьте целевой remote для отправки изменений.",
      );
      add(
        delivery,
        "GitHub",
        "unavailable",
        "Проверьте доступ и обязательные статусы: /muagba-pipeline details.",
      );
    } catch {
      add(
        delivery,
        "Правила поставки",
        "unavailable",
        "Сверьте формат правил и доступ к Git.",
      );
      add(
        tree,
        "Git",
        "unavailable",
        "Проверьте доступ к правилам и их формат.",
      );
    }
  } catch {
    add(
      local,
      "Git",
      "unavailable",
      "Рекомендуем подключить Git для истории изменений. Работать можно без него.",
      false,
    );
    add(
      tree,
      "Git",
      "unavailable",
      "Установите Git и откройте репозиторий с базовым коммитом.",
    );
    add(
      delivery,
      "Git",
      "unavailable",
      "Сначала проверьте репозиторий и remote.",
    );
  }
  const roles = "Расчёт маршрута исполнителей";
  try {
    const { settings, routing } = pipelinePlan(root, main);
    if (!routing)
      add(
        roles,
        "routing.yaml / routing.json",
        "defect",
        "Выберите профиль моделей для управляемого запуска.",
        settings?.managed === true ||
          mechanisms(main)?.orchestration === "managed",
      );
    else if (!models)
      add(
        roles,
        routing.source,
        "unavailable",
        "Сверьте доступность моделей в OpenCode.",
      );
    else {
      if (!activeRoles)
        add(
          roles,
          "OpenCode",
          "unavailable",
          "Активные роли и ограничения запуска не подтверждены.",
        );
      const layers = loadLayers(main, "day");
      add(
        roles,
        "Разрешения запуска",
        "unavailable",
        "Права целевого рабочего дерева проверяются при назначении.",
      );
      for (const kind of kinds) {
        try {
          const choice = route(
            routing.policy,
            models,
            { kind, risk: [] },
            false,
            undefined,
            settings?.roles,
          );
          if (activeRoles && !activeRoles.includes(choice.agent)) {
            add(
              roles,
              "OpenCode",
              "defect",
              `${kind}: проверьте наличие роли ${choice.agent} и её разрешений.`,
            );
            continue;
          }
          if (choice.writer && layers) {
            const decision = layers.decide(
              "shell",
              "./.opencode/check.sh --ready",
              choice.agent,
            );
            add(
              roles,
              decision.source,
              decision.effect === "deny"
                ? "defect"
                : decision.effect === "allow"
                  ? "ok"
                  : "unavailable",
              `${choice.agent} · дневная политика для команды Ready: ${decision.effect}. Сверьте правила роли.`,
            );
          }
          add(
            roles,
            routing.source,
            "ok",
            `${kind} → ${choice.agent}: маршрут рассчитан`,
          );
        } catch {
          add(
            roles,
            routing.source,
            "defect",
            `${kind}: проверьте модель и резерв в активном профиле.`,
          );
        }
      }
    }
  } catch {
    add(
      roles,
      ".muagba/orchestration",
      "defect",
      "Проверьте совместимость версий, манифест и профиль моделей.",
    );
  }
  const checks = "Подтверждение качества";
  const { report } = localPipeline(root, main);
  for (const problem of report.issues) add(checks, "checks", "defect", problem);
  for (const note of report.notes)
    if (!note.startsWith("Роли недоступны"))
      add(checks, "План проверок", "unavailable", note, false);
  try {
    const data = profile(root, report);
    if (!data)
      add(
        checks,
        "check.sh",
        "unavailable",
        "Сверьте пользовательский скрипт вручную.",
      );
    else if (!Object.keys(data.checks).length)
      add(
        checks,
        "checks.yaml",
        "defect",
        "Назначьте проверки: пустой набор не доказывает готовность.",
      );
    else {
      for (const [name, rule] of Object.entries(data.readiness)) {
        const ids = data.groups[rule.group];
        if (
          !Array.isArray(ids) ||
          !ids.some((id) => data.checks[id]?.severity === "blocking")
        )
          add(
            checks,
            "readiness.yaml",
            "defect",
            `${name}: в группе ${rule.group} нет обязательных проверок.`,
          );
      }
      add(
        checks,
        "Отчёт запуска",
        "unavailable",
        "План не доказывает прохождение проверок. Сверьте результат на текущей ревизии.",
      );
    }
  } catch {
    add(
      checks,
      ".muagba/manifest.json",
      existsSync(join(root, ".muagba/manifest.json"))
        ? "defect"
        : "unavailable",
      "Проверьте версию и установку профиля проверок.",
    );
  }
  return quick ? facts : facts.concat(reproduction(root, main));
}

export function renderFindings(facts: Finding[]) {
  const lines = ["Готовность проекта · оценка условий"];
  for (const op of new Set(facts.map((f) => f.operation))) {
    const group = facts.filter((f) => f.operation === op);
    lines.push("", `${op}: ${assess(group)}`);
    const labels = {
      ok: "выполнено",
      defect: "проблема",
      unavailable: "нет данных",
      denied: "отказ доступа",
      not_applicable: "не применяется",
    };
    for (const f of group)
      lines.push(
        `• ${f.required ? "Обязательно" : "Желательно"} · ${labels[f.state]} · ${f.source}: ${f.detail}`,
      );
  }
  return lines.map((l) => l.replace(/[\p{Cc}\p{Cf}`]/gu, " ")).join("\n");
}

export function readinessNotice(root: string, main = root, cache?: string) {
  let previous: Set<string> | undefined;
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const file = cache && join(cache, hash(root) + ".json");
  async function notify(deliver: (text: string) => Promise<unknown>, history?: string) {
    if (history)
      try {
        const saved = JSON.parse(readFileSync(history, "utf8"));
        if (Array.isArray(saved)) previous = new Set(saved);
      } catch {
        /* First launch or unavailable cache. */
      }
    const facts = readiness(root, main, undefined, true);
    const gaps = facts.filter(
      (f) =>
        f.state === "defect" ||
        (f.operation === "Обычная работа" && f.state === "unavailable"),
    );
    const messages = new Set(gaps.map((f) => `${f.operation}: ${f.detail}`));
    const fresh = [...messages].filter((m) => !previous?.has(hash(m)));
    const first = !previous;
    const text =
      first || fresh.length
        ? [
            first
              ? "Можно начать с обсуждения проекта и документов."
              : "Новые ограничения проекта:",
            ...fresh,
            "Возможности: /muagba-pipeline ready · Настройки: /muagba-pipeline settings · Пробная задача: /muagba-pipeline trial",
          ]
            .map((s) => s.replace(/[\p{Cc}\p{Cf}`]/gu, " "))
            .join("\n")
        : "";
    if (text) await deliver(text);
    previous = new Set([...messages].map(hash));
    if (history)
      try {
        const temp = history + "." + randomUUID();
        writeFileSync(temp, JSON.stringify([...previous]), {
          flag: "wx",
          mode: 0o600,
        });
        renameSync(temp, history);
      } catch {
        /* Keep the in-memory history. */
      }
    return text;
  }
  // Hold a separate inode across delivery and atomic rename. Waiting for
  // another instance must not block the event loop that delivers its notice.
  async function shared(deliver: (text: string) => Promise<unknown>) {
    if (!cache || !file) return notify(deliver);
    let fd: number | undefined;
    try {
      mkdirSync(cache, { recursive: true, mode: 0o700 });
      if (realpathSync(cache) !== cache) return notify(deliver);
      fd = openSync(file + ".lock", constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      if (!fstatSync(fd).isFile()) throw Error("Invalid cache lock");
      const descriptor = fd;
      const status = await new Promise<number | null>((done, reject) => {
        spawn("flock", ["-w", "5", "3"], {
          stdio: ["ignore", "ignore", "ignore", descriptor],
        }).once("error", reject).once("exit", done);
      });
      if (status !== 0) {
        closeSync(fd);
        return status === 1 ? "" : notify(deliver);
      }
    } catch {
      if (fd !== undefined) closeSync(fd);
      return notify(deliver);
    }
    try {
      return await notify(deliver, file);
    } finally {
      closeSync(fd);
    }
  }
  // Sessions in this location share the history. Recompute after the
  // previous delivery settles, including when its recipient disappeared.
  let pending = Promise.resolve();
  return (deliver: (text: string) => Promise<unknown>) => {
    const result = pending.then(() => shared(deliver));
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
export function startupNotice(root: string, main: string) {
  return readinessNotice(
    root,
    main,
    join(homedir(), ".cache", "muagba", "readiness"),
  );
}
