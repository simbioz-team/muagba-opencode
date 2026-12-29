import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { diagnosticGit } from "./git.ts";

// Only read declarative fields. Never run a project's scripts or print its shell commands.
export function textFile(root: string, path: string) {
  let file = root;
  for (const part of path.split("/")) {
    file = join(file, part);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (
      stat.isSymbolicLink() ||
      (!stat.isDirectory() && !stat.isFile()) ||
      stat.size > 1024 * 1024
    )
      throw new Error(path);
  }
  return readFileSync(file, "utf8");
}

export type Report = {
  lines: string[];
  issues: string[];
  notes: string[];
  details: string[];
};
const list = (x: unknown): string[] =>
  Array.isArray(x)
    ? x.filter((s) => typeof s === "string")
    : typeof x === "string"
      ? [x]
      : [];
const run = promisify(execFile);
async function output(root: string, tool: string, args: string[]) {
  const { stdout } = await run(tool, args, {
    cwd: root,
    timeout: 4500,
    maxBuffer: 512 * 1024,
    encoding: "utf8",
    env: {
      ...process.env,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout.trim();
}

function accessDenied(error: any) {
  if (
    [401, 403].includes(Number(error?.status)) ||
    /HTTP (401|403)\b/.test(error?.stderr ?? "")
  )
    return true;
  try {
    return [401, 403].includes(Number(JSON.parse(error.stdout).status));
  } catch {
    return false;
  }
}
export async function githubRules(
  repo: string,
  branch: string,
  api = async (suffix: string) =>
    JSON.parse(
      await output(process.cwd(), "gh", [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        `repos/${repo}/${suffix}`,
      ]),
    ),
) {
  const name = encodeURIComponent(branch);
  const info = await api(`branches/${name}`);
  if (info.name !== branch) throw new Error();
  if (info.protected === false) {
    let denied = false;
    const [active, absent] = await Promise.all([
      api(`rules/branches/${name}`).catch((error) => {
        denied ||= accessDenied(error);
        return null;
      }),
      api(`branches/${name}/protection`).then(
        () => false,
        (error) => {
          denied ||= accessDenied(error);
          try {
            const response = JSON.parse(error.stdout);
            return (
              response.message === "Branch not protected" &&
              String(response.status) === "404"
            );
          } catch {
            return false;
          }
        },
      ),
    ]);
    if (denied)
      return "отказ доступа; protected=false, отсутствие защиты не подтверждено";
    return Array.isArray(active) && !active.length && absent
      ? "нет защиты"
      : "protected=false; отсутствие защиты не подтверждено другими запросами";
  }
  if (info.protected !== true) throw new Error();
  const checks = info.protection?.required_status_checks?.contexts ?? [];
  let incomplete = "";
  const rules = await api(`rules/branches/${name}`).catch((error) => {
    incomplete = accessDenied(error)
      ? "отказ доступа к Rules"
      : "Rules недоступны";
    return null;
  });
  const names = new Set<string>(checks);
  if (Array.isArray(rules))
    for (const rule of rules)
      for (const check of rule.parameters?.required_status_checks ?? [])
        names.add(check.context);
  return (
    `защищена; обязательные проверки: ${[...names].join(", ") || "нет данных"}` +
    (Array.isArray(rules) && rules.some((r) => r.type === "pull_request")
      ? "; нужен PR"
      : "") +
    (!Array.isArray(rules)
      ? `; неполные данные: ${incomplete || "неизвестный ответ Rules"}`
      : "")
  );
}

export async function describeGit(
  root: string,
  report: Report,
  lookup = githubRules,
) {
  const { lines, notes: issues, details } = report;
  const path = ".opencode/branch-rules.json";
  let rules;
  try {
    rules = JSON.parse(textFile(root, path) ?? "null");
  } catch {
    issues.push(`${path}: проверьте JSON и доступность файла.`);
  }
  const base = rules?.delivery?.base;
  const remote = rules?.delivery?.remote ?? "origin";
  const git = (...args: string[]) => {
    try {
      return diagnosticGit(root, ...args);
    } catch {
      return "";
    }
  };
  const branch = git("branch", "--show-current");
  const url = /^[\w.-]+$/.test(remote)
    ? git("config", "--get", `remote.${remote}.url`)
    : "";
  const head = git("symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`);
  lines.push(
    "",
    "Git · " +
      (branch || "ветка не определена") +
      ` → ${base ? `${remote}/${base}` : "цель не задана"}`,
  );
  if (head) details.push(`Основная ветка ${remote}: ${head}`);
  if (rules) {
    lines.push(
      "  Локальная защита: " +
        (list(rules.protected).join(", ") || "не указана"),
    );
    details.push(
      `${path}: ` +
        Object.entries(rules.branches ?? {})
          .map(([k, v]) => `${k}: ${v}`)
          .join("; "),
    );
  } else
    issues.push(
      `${path}: правила проекта недоступны. Уточните delivery.base и protected; ограничения встроенного обработчика могут действовать.`,
    );
  const repo = url.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
  )?.[1];
  const targets = new Set<string>([
    ...list(base),
    ...list(rules?.protected),
    ...list(head.split("/").slice(1).join("/")).filter(Boolean),
  ]);
  lines.push("", "CI/CD · GitHub Actions");
  const folder = ".github/workflows";
  let files: string[] = [];
  try {
    if (
      [".github", folder].some((p) =>
        lstatSync(join(root, p), { throwIfNoEntry: false })?.isSymbolicLink(),
      )
    )
      throw new Error();
    files = readdirSync(join(root, folder))
      .filter((f) => /\.ya?ml$/.test(f))
      .sort();
  } catch {
    /* reported below */
  }
  if (!files.length)
    issues.push(
      `${folder}/: workflow не найдены или недоступны. Уточните поставщика CI/CD.`,
    );
  let release = false,
    deploy = false;
  const jobs = new Set<string>();
  const required = list(rules?.delivery?.merge?.requiredChecks);
  for (const file of files) {
    const path = `${folder}/${file}`;
    try {
      const doc = parse(textFile(root, path)!, { maxAliasCount: 0 });
      const events = list(doc.on);
      const triggers = events.length ? events : Object.keys(doc.on);
      const pr = doc.on?.pull_request;
      const forTarget =
        triggers.includes("pull_request") &&
        !!base &&
        (!pr?.branches ||
          (list(pr.branches).includes(base) &&
            !list(pr.branches).some((x) => x.startsWith("!")))) &&
        !pr?.["branches-ignore"] &&
        !pr?.paths &&
        !pr?.["paths-ignore"] &&
        !pr?.types;
      const labels = triggers.map((event) => {
        const filter = doc.on[event];
        const branches = list(filter?.branches),
          tags = list(filter?.tags);
        if (
          event === "pull_request" ||
          event === "pull_request_target" ||
          event === "push"
        )
          for (const b of branches) if (/^[\w./-]+$/.test(b)) targets.add(b);
        if (event === "release" || (event === "push" && tags.length))
          release = true;
        return [
          event,
          ...branches,
          ...tags.map((t) => `тег ${t}`),
          ...list(filter?.types),
        ].join(" ");
      });
      lines.push(`◆ ${file} · ${labels.join(" / ")}`);
      for (const [id, job] of Object.entries<any>(doc.jobs)) {
        if (
          forTarget &&
          !Object.hasOwn(job, "if") &&
          !job.strategy &&
          !job.uses &&
          !job.needs
        )
          jobs.add(typeof job.name === "string" ? job.name : id);
        const needs = list(job.needs);
        const steps = Array.isArray(job.steps) ? job.steps : [];
        const names = steps
          .map((s) => s.name || s.uses?.split("@")[0])
          .filter(Boolean);
        const env =
          typeof job.environment === "string"
            ? job.environment
            : job.environment?.name;
        if (env || /deploy/i.test(id)) deploy = true;
        const events = new Set<string>();
        for (const step of steps)
          if (typeof step.run === "string") {
            for (const m of step.run.matchAll(
              /(?:--event\s+|\bevent=)["']?([\w-]+)/g,
            ))
              events.add(m[1]);
            for (const m of step.run.matchAll(
              /^\s*([\w./-]+)\)\s+event=(merge_to_\w+)/gm,
            )) {
              targets.add(m[1]);
              details.push(`${path} · PR → ${m[1]} → ${m[2]}`);
            }
          }
        const condition =
          typeof job.if === "string"
            ? job.if.match(/github\.event_name\s*==\s*['"](\w+)['"]/)?.[1]
            : undefined;
        lines.push(
          `  ${needs.length ? needs.join(" + ") + " → " : ""}${id}${job.if ? ` (${condition || "по условию"})` : ""}${job.uses ? " (внешний workflow)" : ""}${env ? ` → ${env}` : ""}${events.size ? ` → ${[...events].join(", ")}` : ""}`,
        );
        details.push(
          `${path} · ${id}: ${names.join(" → ") || "шаги без названий или внешний workflow"}${job.if ? "; условие if см. в файле" : ""}`,
        );
      }
    } catch {
      issues.push(
        `${path}: не удалось прочитать триггеры и задания. Проверьте YAML.`,
      );
    }
  }
  for (const check of required) {
    if (!jobs.has(check))
      issues.push(
        `delivery.merge.requiredChecks: «${check}» — запуск для PR в ${base ?? "целевую ветку"} не подтверждён. Сверьте событие, фильтры, внешние статусы и условия задания.`,
      );
  }
  if (!files.length) lines.push("  ? Нет доступных заданий GitHub Actions");
  else
    lines.push(
      "  ✗ Сбой → исправление → повтор CI · запрет слияния зависит от защиты ветки",
    );
  if (!release || !deploy)
    issues.push(
      `${folder}/: ${!release ? "События release или push по тегу не распознаны. " : ""}${!deploy ? "Деплой не распознан." : ""} Путь поставки требует сверки.`,
    );
  if (!repo || repo.endsWith("/..") || repo.endsWith("/.") || !targets.size) {
    issues.push(
      `GitHub → Settings → Rules: нет данных. Проверьте ${remote} и целевые ветки.`,
    );
    return;
  }
  const branches = [...targets].filter(
    (b) =>
      /^[\w.-]+(?:\/[\w.-]+)*$/.test(b) &&
      !b.split("/").some((s) => s === "." || s === ".."),
  );
  if (branches.length > 8)
    issues.push("GitHub: показаны первые 8 веток из настроек.");
  const results = await Promise.all(
    branches
      .slice(0, 8)
      .map(async (b) => [
        b,
        await lookup(repo, b).catch((error) =>
          accessDenied(error)
            ? "отказ доступа; защита не проверена"
            : "нет данных",
        ),
      ]),
  );
  for (const [b, state] of results) {
    lines.push(`  GitHub · ${b}: ${state}`);
    if (state.includes("неполные данные"))
      issues.push(`GitHub · ${b}: ${state}. Проверьте доступ к Rules.`);
    if (state.startsWith("отказ доступа"))
      issues.push(
        `GitHub · ${b}: ${state}. Запросите доступ на чтение правил.`,
      );
    if (state === "нет защиты")
      report.issues.push(
        `GitHub → ${repo} → Settings → Rules → ${b}: protected=false, rules/branches пуст, protection: 404 Branch not protected. GitHub не требует успешного CI через защиту ветки. Настройте обязательный PR и проверки.`,
      );
    if (state.startsWith("protected=false"))
      issues.push(
        `GitHub · ${b}: ${state}. Проверьте права и доступность Rules.`,
      );
    if (state === "нет данных")
      issues.push(
        `GitHub · ${b}: проверьте доступ gh и существование ветки. Защита неизвестна.`,
      );
  }
}
