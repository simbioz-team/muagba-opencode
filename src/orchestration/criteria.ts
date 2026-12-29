import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { treeState } from "../gate.ts";
import { correlate, transcript } from "./history.ts";
import type { Run } from "../orchestration.ts";
import type { orchestration } from "../orchestration.ts";

type Criterion = {
  id: string;
  statement: string;
  verification_method: string;
  confirmed_at?: string | null;
};
type Result = {
  id: string;
  revision: string;
  method: string;
  evidence: string;
  result: "pass" | "fail" | "unknown";
  step?: string;
};
type Source = {
  criteria: Criterion[];
  independent: boolean;
  task: string;
  head: string;
};
const labels = {
  pass: "Выполнено",
  fail: "Не выполнено",
  unknown: "Не проверено",
};
const cell = (s: string) =>
  s
    .replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, " ")
    .replaceAll("|", "¦")
    .trim();

export function snapshot(source: Source) {
  const ids = new Set<string>();
  if (!source.criteria.length) throw new Error("Уточните критерии приёмки");
  const criteria = source.criteria.map(
    ({ id, statement, verification_method, confirmed_at }) => {
      if (!id?.trim() || ids.has(id) || !statement?.trim())
        throw new Error("Нужны уникальные идентификаторы и текст критериев");
      ids.add(id);
      return {
        id,
        statement,
        verification_method: verification_method ?? "",
        confirmed_at: confirmed_at ?? null,
      };
    },
  );
  const { task, head, independent } = source;
  const revision = createHash("sha256")
    .update(JSON.stringify({ task, head, independent, criteria }))
    .digest("hex");
  return { task, head, independent, criteria, revision };
}

export function evaluate(
  source: Source,
  results: Result[],
  run?: Run & { complete: boolean },
) {
  const { criteria, revision, head, independent, task } = snapshot(source);
  const byID = new Map<string, Result>();
  for (const r of results) {
    if (byID.has(r.id) || !criteria.some((c) => c.id === r.id))
      throw new Error(`Повторный или неизвестный критерий ${r.id}`);
    byID.set(r.id, r);
  }
  const writers = new Set([
    run?.coordinator,
    ...(run?.steps ?? []).flatMap((s) =>
      s.attempts.filter((a) => a.route.writer).map((a) => a.sessionID),
    ),
  ]);
  function verified(kind: string) {
    return (
      run?.steps
        .filter((s) => s.kind === kind)
        .flatMap((s) => {
          const a = s.attempts.at(-1);
          return a?.status === "accepted" &&
            a.sessionID &&
            !writers.has(a.sessionID) &&
            a.head === head &&
            !a.route.writer
            ? [{ id: s.id, session: a.sessionID, evidence: a.evidence }]
            : [];
        }) ?? []
    );
  }
  const acceptance = verified("acceptance");
  const review = verified("review");
  function missing(c: Criterion, r: Result | undefined, proof?: string) {
    if (!r) return "Нет результата";
    if (r.revision !== revision) return "Версия изменилась";
    if (!cell(r.method) || !cell(r.evidence))
      return "Нет метода или доказательства";
    if (
      r.step &&
      (r.method.includes(":") ||
        /[\r\n]/.test(r.method + r.evidence) ||
        !proof
          ?.split("\n")
          .includes(`${c.id}: ${r.result}: ${r.method}: ${r.evidence}`))
    )
      return "Нет подтверждения приёмщика для этой версии";
    if (r.result !== "pass") return "";
    if (c.verification_method === "human" && !c.confirmed_at)
      return "Нет подтверждения человека";
    if (independent && !r.step) return "Требуется независимая приёмка";
    if (
      /\b(e2e|tui|ui)\b|визуальн|экран/iu.test(c.verification_method) &&
      !/^(e2e|tui|ui|tmux|playwright|визуальная проверка|экран|терминал)$/iu.test(
        r.method.trim(),
      )
    )
      return "Требуется проверка пользовательского поведения";
    return "";
  }
  const rows = criteria.map((c, index) => {
    const r = byID.get(c.id);
    const step = acceptance.find((a) => a.id === r?.step);
    const problem = missing(c, r, step?.evidence);
    const result = problem || !r ? "unknown" : r.result;
    const checker = problem
      ? "—"
      : step
        ? `acceptance ${step.session}`
        : "координатор";
    return {
      id: c.id,
      result,
      cells: [
        String(index + 1),
        c.statement,
        r?.method || c.verification_method || "—",
        labels[result],
        problem || r!.evidence,
        checker,
      ],
    };
  });
  const count = (value: string) =>
    rows.filter((r) => r.result === value).length;
  const routeComplete =
    (!independent || acceptance.some((a) => a.evidence?.trim())) &&
    (!run || run.complete) &&
    (!run?.steps.some((s) => s.kind === "review") || review.length > 0);
  const ready = count("pass") === rows.length && routeComplete;
  const table = [
    `Приёмка · ${cell(task)} · ${head.slice(0, 12)}`,
    "№ | Критерий | Метод | Результат | Доказательство | Проверяющий",
    ...rows.map((row) => row.cells.map(cell).join(" | ")),
    `Всего ${rows.length} · выполнено ${count("pass")} · не выполнено ${count("fail")} · не проверено ${count("unknown")}`,
    `Ревью: ${review.map((a) => a.id).join(", ") || "не подтверждено"} · Независимая приёмка: ${acceptance.map((a) => a.id).join(", ") || "не подтверждена"}`,
    `Готовность: ${ready ? "да" : "нет"}`,
  ].join("\n");
  return {
    ready,
    routeComplete,
    table,
    revision,
    results: rows.map(({ id, result }) => ({ id, result })),
  };
}

const text = { type: "string", minLength: 1 };
const array = (properties: object, required = Object.keys(properties)) => ({
  type: "array",
  items: { type: "object", properties, required, additionalProperties: false },
});
const properties = {
  task: text,
  local: array({ id: text, statement: text, verification_method: text }),
  independent: { type: "boolean" },
  assignment: text,
  run: text,
  worktree: text,
  results: array(
    {
      id: text,
      revision: text,
      method: text,
      evidence: text,
      step: text,
      result: { type: "string", enum: Object.keys(labels) },
    },
    ["id", "revision", "method", "evidence", "result"],
  ),
};
const name = (event: any) => {
  const ns = event.info?.options?.namespace;
  return ns && !event.tool.startsWith(`${ns}_`)
    ? `${ns}_${event.tool}`
    : event.tool;
};

export function criteriaRun(
  engine: ReturnType<typeof orchestration> | undefined,
  input: any,
  sid: string,
) {
  const binding = engine?.binding(sid);
  if (!input.run && !input.assignment) {
    if (binding) throw new Error("Укажите assignment и run");
    return;
  }
  if (!engine) throw new Error("Нет управляемого прогона");
  // Shared runs use a single coordinator scope; the snapshot remains per card.
  const scope =
    binding && !input.local ? { ...input, task: binding.task } : input;
  return engine.control(scope, sid, "status", input);
}

export function criteriaTool(
  ctx: any,
  root: string,
  load: (
    input: any,
    sid: string,
  ) => (Run & { complete: boolean }) | undefined = () => undefined,
) {
  const cards = new Map<
    string,
    {
      criteria: Criterion[];
      fresh: boolean;
      table?: string;
      revision?: string;
      worktree?: string;
    }
  >();
  const key = (sid: string, id: string) =>
    JSON.stringify([sid, id.toLowerCase()]);
  const plans = new Map<string, string>();
  const unavailable = new Map<string, Set<string>>();
  function current(worktree?: string) {
    let path = root;
    if (worktree) {
      if (!/^[\w-]+$/.test(worktree)) throw new Error("Неверное имя дерева");
      path = join(root, ".opencode", "worktrees", worktree);
      if (realpathSync(path) !== path) throw new Error("Неверный путь дерева");
    }
    const state = treeState(path);
    if (state.dirty)
      throw new Error("Проверка требует чистого дерева результата");
    return state.head;
  }
  return {
    observe(event: any) {
      if (
        !/^narta(-agent)?_(get_task|session_brief|take_task|update_task)$/.test(
          name(event),
        )
      )
        return;
      const output = event.result?.output;
      const data = name(event).endsWith("_session_brief")
        ? output?.data?.task
        : output?.data;
      if (
        event.status !== "completed" ||
        event.result?.metadata?.isError ||
        output?.isError ||
        output?.error ||
        output?.ok === false ||
        output?.errors?.length ||
        !data?.fields?.id ||
        !Array.isArray(data.criteria)
      ) {
        const failed = unavailable.get(event.sessionID) ?? new Set<string>();
        failed.add(String(event.input?.task_id ?? "*").toLowerCase());
        unavailable.set(event.sessionID, failed);
        for (const k of cards.keys())
          if (JSON.parse(k)[0] === event.sessionID) {
            cards.delete(k);
          }
        return;
      }
      const k = key(event.sessionID, data.fields.id);
      for (const [other, v] of cards) {
        if (
          JSON.parse(other)[1] === data.fields.id.toLowerCase() &&
          JSON.stringify(v.criteria) !== JSON.stringify(data.criteria)
        ) {
          cards.delete(other);
        }
      }
      if (name(event).endsWith("_get_task")) {
        const failed = unavailable.get(event.sessionID);
        failed?.delete(data.fields.id.toLowerCase());
        if (data.fields.key) failed?.delete(data.fields.key.toLowerCase());
        if (!failed?.size) unavailable.delete(event.sessionID);
      }
      cards.set(k, {
        criteria: data.criteria,
        fresh: name(event).endsWith("_get_task"),
      });
    },
    before(event: any) {
      if (!/^narta(-agent)?_submit_for_review$/.test(name(event))) return;
      const input = event.input;
      const card = cards.get(key(event.sessionID, input.task_id));
      if (
        !card?.table ||
        !input.summary?.checked?.includes(card.table) ||
        card.revision !== current(card.worktree)
      )
        throw new Error(
          "Перед сдачей: get_task → muagba_criteria → table в summary.checked",
        );
    },
    instruct({ system }: any) {
      system.push({
        type: "text",
        text: "For every task (even without a plan), use muagba_criteria before verification and for the final chat table. For Narta always get_task immediately before each call and include table in submit_for_review summary.checked. Never claim completion with missing checks. Follow skills/run/SKILL.md.",
      });
    },
    register(editor: any) {
      editor.add({
        name: "muagba_criteria",
        description:
          "Snapshot task criteria and revision; supply results to publish the final chat table. Use Narta UUID after get_task, or local name and agreed local criteria without Narta. Set independent per route. Include assignment and run for managed verification.",
        input: {
          type: "object",
          properties,
          required: ["task", "independent"],
          additionalProperties: false,
        },
        async execute(input: any, { sessionID }: any) {
          const k = key(sessionID, input.task);
          const card = cards.get(k);
          if (
            input.local &&
            (card ||
              unavailable.has(sessionID) ||
              /^T-\d+$|^[\da-f-]{36}$/i.test(input.task))
          )
            throw new Error("Для карточки используйте get_task и UUID");
          if (!input.local && !card?.fresh)
            throw new Error("Требуется свежий get_task из Narta");
          const run = load(input, sessionID);
          if (run?.narta && (input.local || run.narta.taskID !== input.task))
            throw new Error("Неверная карточка прогона");
          const source = {
            task: input.task,
            head: current(input.worktree),
            criteria: card?.criteria ?? input.local,
            independent:
              input.independent ||
              !!card?.criteria.some((c) => !c.confirmed_at) ||
              !!run?.steps.some((s) => s.kind === "acceptance"),
          };
          const route = (assignment?: string, runID?: string, independent = input.independent) => JSON.stringify([
            assignment,
            runID,
            independent,
            !!input.local,
            input.worktree,
            input.local && snapshot(source).criteria,
          ]);
          const plan = route(input.assignment, input.run);
          const previous = plans.get(k);
          // A fresh snapshot may add a mandatory plan, never remove or replace it.
          const attaching = !input.results && run && input.assignment && input.run &&
            run.steps.some(s => s.kind === "acceptance") &&
            (previous === route() || (input.independent && previous === route(undefined, undefined, false)));
          if (previous && previous !== plan && !attaching)
            throw new Error("Маршрут проверки изменён");
          if (card) card.fresh = false;
          if (!input.results) {
            const value = snapshot(source);
            plans.set(k, plan);
            return { content: JSON.stringify(value) };
          }
          if (!plans.has(k))
            throw new Error("Сначала получите список критериев");
          // An accept note is written by the coordinator. Only credit evidence
          // actually returned by the independent session for this revision.
          for (const step of run?.steps ?? []) {
            const a = step.attempts.at(-1);
            if (step.kind !== "acceptance" || a?.status !== "accepted")
              continue;
            const rows = a.sessionID
              ? await transcript(a.sessionID).catch(() => [])
              : [];
            const answer =
              a.dispatches?.length && correlate(rows, a.dispatches)?.answer;
            const message: any =
              answer && rows.find((m: any) => m.id === answer);
            const lines: string[] =
              message?.content
                ?.filter((p: any) => p.type === "text")
                .flatMap((p: any) =>
                  p.text.split("\n").map((line: string) => line.trim()),
                ) ?? [];
            a.evidence = lines.includes(snapshot(source).revision)
              ? lines.join("\n")
              : "";
          }
          const valid = () => plans.get(k) === plan &&
            (!card || cards.get(k) === card) && current(input.worktree) === source.head;
          if (!valid())
            throw new Error("Состояние изменилось во время проверки");
          const report = evaluate(source, input.results, run);
          await ctx.session.synthetic({
            sessionID,
            text: report.table,
            description: report.table,
            resume: false,
          });
          let currentReport = false;
          try {
            currentReport = valid();
          } finally {
            if (!currentReport) {
              const text = `Отчёт отозван · ${cell(source.task)} · ${source.head.slice(0, 12)}\nГотовность: нет`;
              await ctx.session.synthetic({sessionID, text, description: text, resume: false});
            }
          }
          if (!currentReport)
            throw new Error(
              "Состояние изменилось при публикации. Перечитайте карточку и повторите проверку.",
            );
          if (
            card &&
            report.routeComplete &&
            input.results.length === source.criteria.length &&
            input.results.every(
              (r: Result) =>
                r.revision === report.revision &&
                r.method.trim() &&
                r.evidence.trim(),
            ) &&
            report.results.every(
              (row) =>
                input.results.find((r: Result) => r.id === row.id)?.result ===
                row.result,
            )
          ) {
            card.table = report.table;
            card.revision = source.head;
            card.worktree = input.worktree;
          }
          return { content: JSON.stringify(report) };
        },
      });
    },
  };
}
