import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orchestration } from "../orchestration.ts";
import { evaluate, snapshot } from "../orchestration/criteria.ts";
import { pipelinePlan } from "./pipeline.ts";
import type { CatalogModel } from "../routing.ts";

// Only the coordinator state machine runs. No session, repository or service adapter.
export function trial(root: string, main = root, models?: CatalogModel[]) {
  const rows: string[] = [];
  const check = (name: string, actual: boolean) =>
    rows.push(`${actual ? "Пройдено" : "Ошибка"} · ${name}`);
  const rejects = (fn: () => unknown, reason: RegExp) => {
    try {
      fn();
    } catch (error) {
      return reason.test(String(error));
    }
    return false;
  };
  const source = {
    task: "fixture",
    head: "initial",
    independent: false,
    criteria: [
      {
        id: "check",
        statement: "Пробная проверка",
        verification_method: "machine",
      },
    ],
  };
  const result = {
    id: "check",
    method: "machine",
    revision: snapshot(source).revision,
    result: "pass" as const,
    evidence: "fixture",
  };
  check("Результат текущей ревизии", evaluate(source, [result]).ready);
  check(
    "После изменения кода зачёт утрачен",
    !evaluate({ ...source, head: "changed" }, [result]).ready,
  );
  const independent = { ...source, independent: true };
  check(
    "Самопроверка не заменяет приёмку",
    !evaluate(independent, [
      { ...result, revision: snapshot(independent).revision },
    ]).ready,
  );
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "muagba-trial-"));
    const engine = orchestration(dir);
    const { settings, routing, preset } = pipelinePlan(root, main);
    const step = {
      id: "job",
      title: "Пробная задача",
      kind: "implementation" as const,
      risk: [],
      resources: ["fixture"],
    };
    const scope = { task: "trial", assignment: "sample", run: "control" };
    const plan = (s: typeof scope) =>
      engine.control(s, "owner", "plan", { steps: [step] }, settings);
    const start = plan(scope);
    check("План → назначение", start.ready.includes(step.id));
    const pause = engine.control(start, "owner", "pause", {});
    check("Пауза закрывает назначения", !pause.ready.length);
    check(
      "Устаревший запрос отклонён",
      rejects(
        () => engine.control(start, "owner", "resume", {}),
        /Stale coordinator/,
      ),
    );
    const resumed = engine.control(pause, "owner", "resume", {});
    check("Возобновление", resumed.ready.includes(step.id));
    const stopped = engine.control(resumed, "owner", "stop", {});
    check(
      "Отмена запрещает возобновление",
      rejects(
        () => engine.control(stopped, "owner", "resume", {}),
        /Stopped run/,
      ),
    );
    engine.control(stopped, "owner", "close", { evidence: "test" });
    if (!routing || !models?.length) {
      rows.push(
        "Не проверено · для пробы исполнителя нужен маршрут и каталог моделей.",
      );
    } else {
      const limit = settings?.maxAttempts ?? preset?.preset.limits?.attempts;
      for (const run of ["success", "failure", "cancel", "timeout", "budget"]) {
        const s =
          run === "budget"
            ? engine.control(
                { ...scope, run },
                "owner",
                "plan",
                { steps: [step], budgetUSD: 1 },
                settings,
              )
            : plan({ ...scope, run });
        const reserve = () =>
          engine.reserve(s, "owner", step.id, routing.policy, models, settings);
        reserve();
        engine.patch(s, "owner", step.id, 1, { sessionID: run });
        if (run === "budget") {
          check(
            "Превышение бюджета запрещает отправку",
            rejects(
              () =>
                engine.send(
                  { ...s, reserveUSD: 2 },
                  "owner",
                  run,
                  1,
                  "fixture",
                  run,
                ),
              /Budget unavailable/,
            ),
          );
          engine.patch(s, "owner", step.id, 1, { status: "failed" });
          engine.control(s, "owner", "close", { evidence: "fixture" });
          continue;
        }
        engine.send(s, "owner", run, 1, "fixture", run);
        const evidence = { step: step.id, attempt: 1, evidence: "fixture" };
        if (run === "cancel") {
          const end = engine.control(s, "owner", "stop", {});
          check(
            "Активный исполнитель удерживает ресурс",
            rejects(
              () => engine.control(end, "owner", "close", evidence),
              /Workers still active/,
            ),
          );
          engine.observe(run, run, { outcome: "interrupted" });
          const closed = engine.control(end, "owner", "close", evidence);
          check(
            "После прерывания можно закрыть без зачёта",
            !!closed.closed && !closed.complete,
          );
          continue;
        }
        if (run === "timeout") {
          engine.observe(run, run);
          check(
            "Нет ответа → требуется сверка",
            engine.control(s, "owner", "status", {}).steps[0].attempts[0]
              .reason === "reconciliation-required",
          );
        }
        if (run === "success") {
          engine.observe(run, run, { outcome: "succeeded", answer: "fixture" });
          engine.finish(
            run,
            "checking",
            "read-only",
            "fixture",
            undefined,
            run,
          );
          check(
            "Тестовый ответ и результат проверки → принятие",
            engine.control(s, "owner", "accept", evidence, settings).complete,
          );
        } else {
          engine.observe(run, run, { outcome: "failed" });
          check(
            "Сбой сервиса → запрет зачёта",
            rejects(
              () => engine.control(s, "owner", "accept", evidence, settings),
              /Expected current/,
            ),
          );
          const back = engine.control(s, "owner", "rework", evidence, settings);
          check("Возврат на доработку", back.ready.includes(step.id));
          if (limit === 1)
            check("Лимит попыток", rejects(reserve, /Attempt\/resource/));
          else {
            check("Повтор разрешён", reserve().attempt.number === 2);
            engine.patch(s, "owner", step.id, 2, { status: "failed" });
            if (limit === 2)
              check(
                "Лимит попыток",
                rejects(() => {
                  engine.control(
                    s,
                    "owner",
                    "rework",
                    { ...evidence, attempt: 2 },
                    settings,
                  );
                  reserve();
                }, /Attempt\/resource|rework limit/),
              );
            else rows.push("Не проверено · исчерпание лимита попыток");
          }
        }
        engine.control(s, "owner", "close", evidence);
      }
    }
  } catch {
    rows.push(
      "Не проверено · проба прервана. Сверьте профиль, модель, лимиты и временный каталог.",
    );
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  return [
    "Пробная задача · переходы координатора с тестовыми ответами",
    ...new Set(rows),
    "Не проверено · реальные таймеры, код проекта, Narta, ревью, CI, публикация и деплой.",
  ].join("\n");
}
