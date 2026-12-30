import type { Plugin } from "@opencode/plugin";
import { join } from "node:path";
import { inventory, readiness, renderFindings } from "./readiness.ts";
import { trial } from "./trial.ts";
import type { CatalogModel } from "../routing.ts";
import { askForm } from "../routing-admin.ts";
import {
  parseConfiguration,
  writeOverrideValue,
} from "../configuration/index.ts";
import {
  commitChanges,
  readSafe,
  type Change,
} from "../configuration/update-store.ts";
import { checksConfigurationDefinitions } from "../checks/setup.ts";
import {
  localPipeline,
  renderPipeline,
  workflowPath,
  type Fix,
} from "./pipeline.ts";

const name = "muagba-pipeline";
const usage = `/${name} [ready | settings | trial | details | audit | fix | fix rollback]`;
const inputs = [
  ".muagba/manifest.json",
  ".muagba/config.yaml",
  ".muagba/defaults/config.yaml",
  ...checksConfigurationDefinitions().flatMap((d) => [
    `.muagba/${d.path}`,
    `.muagba/defaults/${d.path}`,
  ]),
];

function snapshot(root: string): Change[] {
  return inputs.map((path) => {
    const before = readSafe(root, path);
    return { path, before, after: before };
  });
}

function diff(change: Change) {
  const a = (change.before ?? "").split("\n"),
    b = (change.after ?? "").split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (a.length > start && b.length > start && a.at(-1) === b.at(-1)) {
    a.pop();
    b.pop();
  }
  return [
    `--- ${change.path}${change.before === null ? " (создать)" : ""}`,
    `+++ ${change.path}${change.after === null ? " (удалить)" : ""}`,
    `@@ строка ${start + 1} @@`,
    ...a.slice(start).map((s) => "-" + s),
    ...b.slice(start).map((s) => "+" + s),
  ].join("\n");
}

function target(changes: Change[]) {
  return changes.find((c) => c.path === workflowPath)!;
}

function proposal(changes: Change[], fixes: Fix[]) {
  const file = target(changes);
  for (const fix of fixes)
    file.after = writeOverrideValue(
      file.after ?? "",
      [fix.event, fix.field],
      fix.value,
      workflowPath,
    );
  parseConfiguration(file.after!, workflowPath);
}

// Keep only the last inverse in this session. No project history file, no replay after reload.
export async function registerPipeline(
  ctx: Pick<Plugin.Context, "command" | "session">,
  root: string,
  main: string,
  night: (id: string) => boolean | Promise<boolean>,
  signal: AbortSignal,
  models?: () => Promise<CatalogModel[]>,
  roles?: () => Promise<string[]>,
) {
  let undo: { sessionID: string; changes: Change[] } | undefined;
  let busy = false;
  await ctx.command.transform((editor) =>
    editor.add({
      name,
      description:
        "Путь от задачи до поставки: проверки, Git, аудит и исправления",
      async execute({ sessionID, prompt }) {
        const mode = prompt.text.trim();
        const send = async (text: string, formReady = false) => {
          await ctx.session.synthetic({
            sessionID,
            text,
            // OpenCode 2.6 renders the description in the transcript.
            description: text.replace(/^```(?:text|diff)?$\n?/gm, ""),
            ...(formReady ? { metadata: { muagbaFormReady: true } } : {}),
            resume: false,
          });
        };
        if (mode === "ready" || mode === "settings" || mode === "trial") {
          const catalog = await models?.().catch(() => undefined);
          if (mode === "trial") return send(trial(root, main, catalog));
          const active = await roles?.().catch(() => undefined);
          const report = renderFindings(
            readiness(root, main, catalog, false, active),
          );
          return send(
            mode === "settings"
              ? `${report}\n\n${inventory(root, main)}`
              : report,
          );
        }
        if (!["", "details", "audit", "fix", "fix rollback"].includes(mode))
          return send(usage);
        const inspect = () => renderPipeline(root, main, "audit").then(send);
        if (!mode.startsWith("fix"))
          return send(await renderPipeline(root, main, mode));
        if (busy) return send("Дождитесь завершения предыдущего согласования.");
        const allowed = async () => {
          const session = await ctx.session.get({ sessionID });
          return (
            !session.parentID &&
            session.location?.directory === root &&
            !(await night(sessionID)) &&
            !signal.aborted
          );
        };
        const rollback = mode === "fix rollback";
        const approval = AbortSignal.any([
          signal,
          AbortSignal.timeout(600_000),
        ]);
        busy = true;
        let written = false;
        try {
          if (!(await allowed()))
            return await send(
              "Исправления доступны днём в основной сессии проекта.",
            );
          const changes = rollback
            ? undo?.sessionID === sessionID
              ? undo.changes
              : undefined
            : snapshot(root);
          if (!changes)
            return await send("В этой сессии нет исправления для отката.");
          const file = target(changes);
          if (!rollback) {
            const { fixes } = localPipeline(root, main);
            if (!fixes.length) return await inspect();
            const choices = [
              "Необязательные изменения профиля. Выберите только нужные для вашего проекта.",
              ...fixes.map((f, i) => `${i + 1}. ${f.description}`),
            ].join("\n");
            const selected = await askForm(
              ctx,
              sessionID,
              "Выберите исправления",
              fixes.map((f, i) => ({
                key: `fix${i}`,
                title: f.description,
                type: "string",
                required: true,
                custom: false,
                default: "skip",
                options: [
                  { value: "skip", label: "Пропустить" },
                  { value: "yes", label: "Включить в предпросмотр" },
                ],
              })),
              approval,
              () => send(choices, true),
            );
            const chosen = fixes.filter(
              (_, i) => selected[`fix${i}`] === "yes",
            );
            if (!chosen.length)
              return await send("Ничего не выбрано. Без записи.");
            proposal(changes, chosen);
          }
          if (changes.some((c) => readSafe(root, c.path) !== c.before))
            return await send(
              "Настройки изменились. Повторите аудит. Без записи.",
            );
          const action = rollback ? "Откатить" : "Применить";
          const preview = `${join(root, file.path)}\n\`\`\`diff\n${diff(file)}\n\`\`\``;
          const answer = await askForm(
            ctx,
            sessionID,
            `${action} показанные изменения?`,
            [
              {
                key: "decision",
                type: "string",
                title: "Подтверждение владельца",
                description: preview,
                required: true,
                custom: false,
                default: "cancel",
                options: [
                  { value: "cancel", label: "Отмена" },
                  { value: "apply", label: action },
                ],
              },
            ],
            approval,
            () => send(preview, true),
          );
          if (
            answer.decision !== "apply" ||
            !(await allowed()) ||
            approval.aborted
          )
            return await send("Отменено. Без записи.");
          commitChanges(root, changes);
          written = true;
          undo = rollback
            ? undefined
            : {
                sessionID,
                changes: changes.map((c) => ({
                  ...c,
                  before: c.after,
                  after: c.before,
                })),
              };
          await send(
            rollback
              ? "Изменение отменено."
              : `Исправление применено. До перезагрузки: /${name} fix rollback`,
          );
          await inspect();
        } catch {
          await send(
            written
              ? "Запись выполнена. Повторите аудит."
              : "Операция отменена или файлы недоступны либо изменились. Проверьте конфигурацию и повторите аудит.",
          );
        } finally {
          busy = false;
        }
      },
    }),
  );
}
