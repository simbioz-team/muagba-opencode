import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { agentDir } from "../config.ts";
import { readConfiguration } from "../configuration/index.ts";
import { orchestration } from "../orchestration.ts";
import { runtimePaths } from "../shared/runtime-paths.ts";
import type { Usage } from "../usage.ts";
import type { AuditEvent, AuditFilters } from "./audit-types.ts";
import schema from "./audit.schema.json" with { type: "json" };

export type { AuditEvent, AuditFilters } from "./audit-types.ts";

const day = 86400000;
const date = (at: number) => new Date(at).toISOString().slice(0, 10);
const key = (...parts: unknown[]) => JSON.stringify(parts);
const code = (v: unknown) =>
  typeof v === "string" &&
  /^[\w][\w.:-]{0,191}$/.test(v) &&
  !/^(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)/i.test(v)
    ? v
    : undefined;

function config(root: string) {
  const file = join(root, ".muagba/permissions/audit.yaml");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || realpathSync(file) !== file))
    throw new Error("audit.yaml");
  const values = stat ? readConfiguration(file, schema) : {};
  return {
    retentionDays: Number(
      values.retentionDays ?? schema.properties.retentionDays.default,
    ),
    repeatThreshold: Number(
      values.repeatThreshold ?? schema.properties.repeatThreshold.default,
    ),
  };
}

function ruleFile(root: string, value?: string) {
  if (typeof value !== "string") return;
  const file = value.startsWith("/") ? relative(root, value) : value;
  if (
    /^(?:\.muagba\/(?:(?:defaults\/)?permissions|local)\/|\.opencode\/)?(?:[\w-]+\/)?[\w.-]+\.(?:yaml|jsonc?|txt)$/.test(
      file,
    )
  )
    return file;
}

// Project a fresh object on both boundaries: a newer producer or a damaged
// log must never smuggle tool input into storage or the report.
function sanitize(e: AuditEvent, root: string) {
  const session = code(e.session);
  const at = e.at ?? Date.now();
  if (
    !session ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    at > 253402300799999 ||
    ![
      "attempt",
      "decision",
      "question",
      "answer",
      "blocked",
      "deferred",
      "error",
    ].includes(e.kind)
  )
    throw new Error("event");
  const request = code(e.request);
  const answer = ["once", "always", "reject"].includes(e.answer!)
    ? e.answer
    : undefined;
  if (
    (["question", "answer"].includes(e.kind) && !request) ||
    (e.kind === "answer" && !answer)
  )
    throw new Error("request");
  return {
    kind: e.kind,
    session,
    at,
    id: code(e.id) ?? randomUUID(),
    attempt: code(e.attempt),
    request,
    call: code(e.call),
    task: code(e.task),
    parent: code(e.parent),
    role: code(e.role),
    operation: code(e.operation) ?? "unknown",
    tool: code(e.tool),
    stage: code(e.stage),
    model:
      typeof e.model === "string" &&
      e.model.split(/[/#]/).length <= 3 &&
      e.model.split(/[/#]/).every(code)
        ? e.model
        : undefined,
    mode: e.mode === "night" || e.mode === "day" ? e.mode : undefined,
    source: code(e.source) ?? ruleFile(root, e.source) ?? "unknown",
    reason:
      code(e.reason) ??
      (e.decision === "deny" ? (code(e.source) ?? "unknown") : undefined),
    decision: ["allow", "ask", "deny"].includes(e.decision!)
      ? e.decision
      : undefined,
    answer,
    saved: e.saved === true,
    taskBlocked: e.taskBlocked === true,
    rules: e.rules?.map((r) => {
      if (
        !["allow", "ask", "deny"].includes(r.group) ||
        !Number.isSafeInteger(r.position) ||
        r.position < 0
      )
        throw new Error("rule");
      return {
        source: code(r.source) ?? "unknown",
        file: ruleFile(root, r.file),
        group: r.group,
        effect: r.effect && ["allow","ask","deny"].includes(r.effect) ? r.effect : r.group,
        position: r.position,
      };
    }),
  };
}
type Event = ReturnType<typeof sanitize>;

function openLog<T>(file: string, append: boolean, action: (fd: number) => T) {
  const mode = append
    ? constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT
    : constants.O_RDONLY;
  const fd = openSync(
    file,
    mode | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid!() ||
      stat.mode & 0o077
    )
      throw new Error("private log");
    return action(fd);
  } finally {
    closeSync(fd);
  }
}

function delivery(e: Event) {
  return key(
    e.session,
    e.kind,
    e.kind === "question" || e.kind === "answer" ? e.request : e.id,
  );
}

function readEvents(files: string[], root: string, warnings: Set<string>) {
  const events = new Map<string, Event>();
  for (const file of files) {
    try {
      const text = openLog(file, false, (fd) => readFileSync(fd, "utf8"));
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const row = JSON.parse(line);
          if (!code(row.id) || !Number.isSafeInteger(row.at))
            throw new Error("row");
          const e = sanitize(row, root);
          if (!events.has(delivery(e))) events.set(delivery(e), e);
        } catch {
          warnings.add("Повреждённая запись журнала пропущена.");
        }
      }
    } catch {
      warnings.add("Часть журнала недоступна.");
    }
  }
  return [...events.values()].sort((a, b) => a.at - b.at);
}

function expenses(events: Event[], usage: Usage[]) {
  const sessions = new Map<string, Set<string>>();
  for (const e of events) {
    if (!sessions.has(e.session)) sessions.set(e.session, new Set());
    if (e.call) sessions.get(e.session)!.add(key(e.task, e.call));
  }
  const seen = new Set<string>();
  const calls = [];
  const context = new Map<
    string,
    { session: string; recordedUSD: number; unpriced: number }
  >();
  for (const row of usage) {
    const refs = sessions.get(row.sessionID);
    if (!refs || seen.has(row.id)) continue;
    seen.add(row.id);
    const cost = Number.isFinite(row.cost) && row.cost! > 0 ? row.cost : null;
    const session = row.sessionID;
    const total = context.get(session) ?? {
      session,
      recordedUSD: 0,
      unpriced: 0,
    };
    if (cost === null) total.unpriced++;
    else total.recordedUSD += cost;
    context.set(session, total);
    const short = row.id.startsWith(`${session}:`)
      ? row.id.slice(session.length + 1)
      : row.id;
    if (
      code(row.id) &&
      [row.id, short].some(
        (id) => refs.has(key(row.task, id)) || refs.has(key(undefined, id)),
      )
    )
      calls.push({ session, call: row.id, recordedUSD: cost });
  }
  return {
    calls,
    recordedUSD:
      calls.length && calls.some((c) => c.recordedUSD !== null)
        ? calls.reduce((sum, c) => sum + (c.recordedUSD ?? 0), 0)
        : null,
    // Whole-session totals include linked calls and are never added to them.
    sessionContext: [...context.values()],
  };
}

function frequency(rows: Event[]) {
  const counts = new Map<string, number>();
  for (const e of rows)
    counts.set(e.operation, (counts.get(e.operation) ?? 0) + 1);
  return Array.from(counts, ([operation, count]) => ({
    operation,
    count,
  })).sort((a, b) => b.count - a.count);
}

const requestKey = (e: Event) => key(e.session, e.request);
const attemptKey = (e: Event) => key(e.session, e.attempt ?? e.request ?? e.id);
const scope = (e: Event) => key(e.session, e.task, e.role, e.operation);

function summarize(all: Event[], events: Event[], threshold: number) {
  const answers = new Map(
    all.filter((e) => e.kind === "answer").map((e) => [requestKey(e), e]),
  );
  const questions = events.filter((e) => e.kind === "question");
  const waits = questions.map((q) => {
    const a = answers.get(requestKey(q));
    return {
      session: q.session,
      request: q.request,
      answer: a?.answer ?? "unanswered",
      waitMs: a && a.at >= q.at ? a.at - q.at : null,
    };
  });
  const always = new Set<string>();
  const afterAlways = [];
  const selected = new Set(events);
  const requests = new Map(
    all.filter((e) => e.kind === "question").map((e) => [requestKey(e), e]),
  );
  for (const e of all) {
    if (e.kind === "answer" && e.answer === "always") {
      const q = requests.get(requestKey(e));
      if (q) always.add(scope(q));
    }
    if (e.kind === "question" && selected.has(e) && always.has(scope(e)))
      afterAlways.push(e);
  }
  const denied = new Map<string, Event>();
  const previous = new Map<string, Event>();
  const switches = [];
  for (const e of events) {
    const prior = previous.get(scope(e));
    if (
      prior &&
      e.tool &&
      prior.tool &&
      prior.tool !== e.tool &&
      attemptKey(prior) !== attemptKey(e)
    ) {
      switches.push({
        before: prior.id,
        after: e.id,
        from: prior.tool,
        to: e.tool,
      });
      previous.delete(scope(e));
    }
    if (
      e.kind === "decision" &&
      e.decision === "deny" &&
      !denied.has(attemptKey(e))
    ) {
      denied.set(attemptKey(e), e);
      previous.set(scope(e), e);
    }
  }
  const denials = [...denied.values()];
  function repeats(rows: Event[]) {
    const counts = new Map<
      string,
      {
        session: string;
        task?: string;
        role?: string;
        operation: string;
        count: number;
      }
    >();
    for (const e of rows) {
      const { session, task, role, operation } = e;
      const item = counts.get(scope(e)) ?? {
        session,
        task,
        role,
        operation,
        count: 0,
      };
      item.count++;
      counts.set(scope(e), item);
    }
    return [...counts.values()].filter((r) => r.count >= threshold);
  }
  const conflicts = events.filter(
    (e) => new Set(e.rules?.map((r) => r.effect)).size > 1,
  );
  const blocked = events.filter((e) => e.kind === "blocked");
  const deferred = events.filter((e) => e.kind === "deferred");
  const night = (e: Event) => e.mode === "night";
  const recommendations = [];
  function advise(rows: Event[], message: string) {
    if (rows.length)
      recommendations.push({
        ownerDecisionRequired: true,
        message,
        roles: [...new Set(rows.map((e) => e.role ?? "unknown"))],
      });
  }
  advise(
    denials,
    "Проверьте итоговое правило. Изменение базы расширит доступ и для других ролей.",
  );
  advise(
    conflicts,
    "Сверьте порядок правил роли и режима: последнее совпадение меняет доступ.",
  );
  advise(
    afterAlways,
    "Проверьте область и отзыв согласия. Повтор вопроса не подтверждает применение согласия.",
  );
  advise(
    questions,
    "Перед переносом личного согласия проверьте, какие роли получат доступ без вопроса.",
  );
  if (switches.length)
    advise(
      denials,
      "Проверьте одинаковые ограничения инструментов для роли. Смена инструмента не доказывает нарушение.",
    );
  return {
    attempts: new Set(
      events
        .filter((e) => e.kind !== "answer" && e.kind !== "error")
        .map(attemptKey),
    ).size,
    denials: denials.length,
    questions: questions.length,
    answers: events.filter((e) => e.kind === "answer").length,
    rejected: events.filter((e) => e.kind === "answer" && e.answer === "reject")
      .length,
    unanswered: waits.filter((w) => w.answer === "unanswered").length,
    waits,
    blocked: blocked.length,
    deferred: deferred.length,
    saved: events.some(e => e.saved) ? events.filter((e) => e.saved).length : null,
    alwaysReplies: events.filter(e => e.kind === "answer" && e.answer === "always").length,
    frequentDenials: frequency(denials),
    frequentQuestions: frequency(questions),
    repeatedDenials: repeats(denials),
    afterAlways,
    switches,
    conflicts,
    recommendations,
    morning: {
      denials: denials.filter(night),
      deferred: deferred.filter(night),
      blocked: blocked.filter(night),
      repeatedDenials: repeats(denials.filter(night)),
      blockedTasks: events.some(e => night(e) && e.taskBlocked) ? [
        ...new Set(
          events
            .filter((e) => night(e) && e.taskBlocked && e.task)
            .map((e) => e.task),
        ),
      ] : null,
    },
  };
}

export function createAudit(main: string, initialPaths?: ReturnType<typeof runtimePaths>) {
  const failures = new Set<string>();
  const project = createHash("sha256").update(main).digest("hex");
  // Keep the journal beside the other logs for this plugin lifetime, even
  // when the first audited tool initializes the project manifest.
  let runtime = initialPaths;
  let lastCleanup = "";
  function prepare(report: boolean) {
    const root = realpathSync(main);
    const settings = config(root);
    runtime ??= runtimePaths(root);
    if (!runtime.morning) throw new Error("unsafe logs");
    const dir = join(dirname(runtime.morning), "permission-audit");
    let ancestor = dir;
    while (!lstatSync(ancestor, { throwIfNoEntry: false }))
      ancestor = dirname(ancestor);
    if (realpathSync(ancestor) !== ancestor) throw new Error("symlink");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (
      realpathSync(dir) !== dir ||
      stat.uid !== process.getuid!() ||
      stat.mode & 0o077 ||
      !stat.isDirectory()
    )
      throw new Error("private directory");
    const oldest = date(Date.now() - (settings.retentionDays - 1) * day);
    const files: string[] = [];
    if (report || oldest !== lastCleanup) {
      for (const name of readdirSync(dir).sort()) {
        if (!/^\d{4}-\d\d-\d\d\.jsonl$/.test(name)) continue;
        const path = join(dir, name);
        if (name.slice(0, 10) >= oldest) files.push(path);
        else {
          try {
            openLog(path, false, () => unlinkSync(path));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
              failures.add("Ошибка очистки журнала.");
          }
        }
      }
      lastCleanup = oldest;
    }
    return { root, dir, files, oldest, ...settings };
  }
  return {
    write(event: AuditEvent) {
      try {
        const { root, dir, oldest } = prepare(false);
        const row = sanitize(event, root);
        if (date(row.at) < oldest) return false;
        const data = Buffer.from(JSON.stringify(row) + "\n");
        openLog(join(dir, `${date(row.at)}.jsonl`), true, (fd) => {
          if (writeSync(fd, data) !== data.length)
            throw new Error("short write");
        });
        return true;
      } catch {
        failures.add(
          "Не удалось записать событие разрешений. Проверьте журнал и .muagba/permissions/audit.yaml.",
        );
        return false;
      }
    },
    report(filters: AuditFilters = {}, ledger?: Usage[]) {
      const warnings = new Set<string>();
      let all: Event[] = [];
      let threshold = schema.properties.repeatThreshold.default;
      try {
        const storage = prepare(true);
        threshold = storage.repeatThreshold;
        all = readEvents(storage.files, storage.root, warnings);
      } catch {
        warnings.add(
          "Журнал недоступен. Проверьте права и .muagba/permissions/audit.yaml.",
        );
      }
      const { from, to, project: target, ...match } = filters;
      const events = all.filter(
        (e) =>
          (!target || target === project) &&
          (from == null || e.at >= from) &&
          (to == null || e.at < to) &&
          Object.entries(match).every(
            ([k, v]) => v === undefined || e[k as keyof Event] === v,
          ),
      );
      if (!events.length)
        warnings.add("Нет событий в выборке. Успех операций неизвестен.");
      if (!events.some((e) => e.source === "opencode"))
        warnings.add("Нет подтверждения полноты событий OpenCode.");
      if (events.some((e) => e.kind === "error"))
        warnings.add("При проверке разрешений зарегистрированы ошибки.");
      let usage: Usage[] = [];
      if (events.length) {
        try {
          usage = ledger ?? orchestration(agentDir(main), runtime).snapshot().usage;
        } catch {
          warnings.add("История расходов недоступна.");
        }
      }
      return {
        project,
        events,
        ...summarize(all, events, threshold),
        costs: expenses(events, usage),
        warnings: [...failures, ...warnings],
      };
    },
  };
}
