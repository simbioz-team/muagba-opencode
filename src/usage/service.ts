import { join } from "node:path";
import { annotateSteps, orchestration } from "../orchestration.ts";
import { modelName, type ModelRef } from "../routing.ts";
import type { RuntimePaths } from "../shared/runtime-paths.ts";
import { callCollector } from "../usage.ts";
import { ledger } from "./bridge.ts";
import { taskTracker } from "./narta.ts";

type Request = {
  sessionID: string;
  agent: string;
  model: ModelRef;
  kind: string;
};
type Session = {
  projectID?: string;
  location?: { directory?: string };
  parentID?: string;
  agent?: string;
  tokens?: Counts;
  cost?: number;
};
type Counts = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};
function counts(tokens?: Counts) {
  if (!tokens) return;
  const values = [
    tokens.input,
    tokens.output,
    tokens.reasoning,
    tokens.cache?.read,
    tokens.cache?.write,
  ];
  if (values.every((n) => Number.isSafeInteger(n) && n >= 0)) return values;
}
type Options = {
  root: string;
  paths: RuntimePaths;
  projectID?: string;
  session: (id: string) => Promise<Session | undefined>;
  models: () => Promise<
    (ModelRef & { cost?: unknown; limit?: { context?: number } })[]
  >;
  engine?: Pick<
    ReturnType<typeof orchestration>,
    "binding" | "accounting" | "collect"
  >;
  warn: (operation: string) => void;
};

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.set(key, value);
  if (map.size > 1024) map.delete(map.keys().next().value!);
}

export function usageService(options: Options, run = ledger) {
  const { root, paths, projectID, engine, warn } = options;
  const tracker = taskTracker();
  const collect = callCollector((id) => {
    try {
      return engine?.binding(id);
    } catch {
      warn("binding");
      return undefined;
    }
  });
  async function local(id: string) {
    const info = await options.session(id);
    if (!info) throw new Error("Missing session");
    if (projectID && info.projectID !== projectID) return;
    if (info.location?.directory !== root) return;
    return info;
  }

  // Only share concurrent work. The ledger owns expiry and configuration changes.
  type Snapshot = { prepared: unknown; contextWindow?: number };
  const pending = new Map<string, Promise<Snapshot>>();
  async function prepare(model: ModelRef): Promise<Snapshot> {
    const key = modelName(model);
    if (!key) return { prepared: null };
    const existing = pending.get(key);
    if (existing) return existing;
    const work = (async () => {
      const models = await options.models().catch(() => {
        warn("catalog");
        return [];
      });
      const m = models.find(
        (m) => m.providerID === model.providerID && m.id === model.id,
      );
      const contextWindow = m?.limit?.context;
      const output = await run(paths, {
        action: "prepare",
        model: key,
        catalog: { cost: m?.cost, contextWindow },
      });
      return { prepared: JSON.parse(output), contextWindow };
    })().catch(() => {
      warn("prepare");
      return { prepared: null };
    });
    pending.set(key, work);
    try {
      return await work;
    } finally {
      pending.delete(key);
    }
  }

  // Auxiliary usage events omit agent and model. Keep only the request metadata,
  // never the request (it also carries headers and the provider URL).
  type Meta = Snapshot & { agent: string; model: ModelRef; started: number };
  const requests = new Map<string, Meta[]>();
  const primaryAgents = new Map<string, string>();
  // The public subscription does not always publish usage.recorded. Reconcile
  // a single outstanding auxiliary request against its preflight totals, less
  // every observed step/compaction. Never divide an ambiguous delta by guess.
  type Lookup = ReturnType<typeof tracker.snapshot>;
  type Window = {
    kind: string;
    base: number[];
    cost?: number;
    missing: Set<string>;
    warned?: boolean;
    update?: {
      id: string;
      at: number;
      total: number[];
      cost?: number;
      lookup: Lookup;
    };
  };
  const windows = new Map<string, Window>();
  const active = new Map<string, boolean>();
  const derived = new Map<string, number>();
  function signature(id: string, kind: string, values: number[]) {
    return JSON.stringify([id, kind, ...values]);
  }
  async function request({ sessionID, agent, model, kind }: Request) {
    try {
      const session = await local(sessionID);
      if (!session) return;
      if (kind === "primary") remember(primaryAgents, sessionID, agent);
      const snapshot = await prepare(model);
      const key = `${sessionID}:${kind}`;
      const queue = requests.get(key) ?? [];
      queue.push({ agent, model, started: Date.now(), ...snapshot });
      if (queue.length > 32) queue.shift();
      remember(requests, key, queue);
      if (kind === "title" || kind === "generate") {
        const base = counts(session.tokens);
        if (queue.length !== 1 || windows.has(sessionID)) {
          windows.delete(sessionID);
          warn("ambiguous-usage");
        } else if (base)
          remember(windows, sessionID, {
            kind,
            base,
            cost: session.cost,
            missing: new Set<string>(),
          });
      }
    } catch {
      warn("session");
    }
  }

  // Snapshot the binding synchronously, before the next lifecycle event. Serialize
  // writes separately so a slow ledger never blocks the shared event subscription.
  let writes = Promise.resolve();
  const saved = new Map<
    string,
    { incomplete?: ReturnType<typeof collect>; meta?: Meta; lookup?: Lookup }
  >();
  function reconcile(sessionID: string) {
    const window = windows.get(sessionID);
    if (window?.update && window.missing.size) {
      if (!window.warned) warn("ambiguous-usage");
      window.warned = true;
      return;
    }
    if (
      !window?.update ||
      active.has(sessionID) ||
      requests.has(`${sessionID}:primary`) ||
      requests.has(`${sessionID}:compaction`)
    )
      return;
    const { id, at, total, cost } = window.update;
    const delta = total.map((n, i) => n - window.base[i]);
    if (delta.some((n) => n < 0) || !delta.some((n) => n > 0)) return;
    const [input, output, reasoning, read, write] = delta;
    const tokens = { input, output, reasoning, cache: { read, write } };
    const amount = cost - window.cost;
    const source = window.kind;
    windows.delete(sessionID);
    const result = record(
      {
        type: "session.usage.recorded",
        id,
        created: at,
        data: {
          sessionID,
          source,
          tokens,
          cost: amount >= 0 ? amount : null,
        },
      },
      window.update.lookup,
    );
    const key = signature(sessionID, source, delta);
    remember(derived, key, (derived.get(key) ?? 0) + 1);
    return result;
  }
  function record(event: any, synthetic?: Lookup): Promise<void> | undefined {
    const sessionID = event.data?.sessionID;
    if (
      !sessionID ||
      (event.location?.directory && event.location.directory !== root)
    )
      return;
    const window = windows.get(sessionID);
    if (event.type === "session.usage.updated") {
      const total = counts(event.data.tokens);
      if (window && total && event.id) {
        window.update = {
          total,
          id: event.id,
          at: event.created,
          cost: event.data.cost,
          lookup: tracker.snapshot(),
        };
        return reconcile(sessionID);
      }
      return;
    }
    if (
      ["session.step.started", "session.compaction.started"].includes(
        event.type,
      )
    )
      remember(active, sessionID, true);
    if (event.type === "session.step.started" && event.data.agent)
      remember(primaryAgents, sessionID, event.data.agent);
    if (
      event.type === "session.usage.recorded" &&
      !["title", "generate"].includes(event.data?.source)
    )
      return;
    if (event.type === "session.execution.succeeded")
      return reconcile(sessionID);
    const call = collect(event);
    if (!call) return;
    const { row } = call;
    const key = `${sessionID}:${row.source === "assistant" ? "primary" : row.source}`;
    const previous = saved.get(row.id);
    if (previous && (!previous.incomplete || row.missingTokens)) return;
    const earlier = previous?.incomplete;
    const owner = earlier ? earlier.owner : call.owner;
    const values = counts(event.data.tokens);
    let clarified = false;
    if (row.source === "assistant" || row.source === "compaction") {
      if (!earlier) active.delete(sessionID);
      if (window && !values) {
        // A cumulative update cannot tell us how much this step consumed.
        // Only a later update and a token-bearing replay of this ID can.
        if (window.update && !window.warned) {
          warn("ambiguous-usage");
          window.warned = true;
        }
        window.missing.add(row.id);
        window.update = undefined;
        if (window.missing.size > 1024) {
          windows.delete(sessionID);
          warn("ambiguous-usage");
        }
      } else if (window && (!earlier || window.missing.has(row.id))) {
        clarified = window.missing.delete(row.id);
        window.base = window.base.map((n, i) => n + values[i]);
        window.cost += row.cost;
      }
    } else {
      if (!synthetic && values) {
        const k = signature(sessionID, row.source, values);
        const remaining = derived.get(k);
        if (remaining) {
          if (remaining === 1) derived.delete(k);
          else derived.set(k, remaining - 1);
          remember(saved, row.id, {});
          return;
        }
      }
      if (window?.kind === row.source) windows.delete(sessionID);
    }
    const queue = requests.get(key);
    const index =
      queue?.findIndex(
        (m) => !call.model || modelName(m.model) === row.model,
      ) ?? -1;
    const meta = previous
      ? previous.meta
      : index >= 0
        ? queue.splice(index, 1)[0]
        : undefined;
    const lookup = previous?.lookup ?? synthetic ?? tracker.snapshot();
    const entry = row.missingTokens ? { incomplete: call, meta, lookup } : {};
    remember(saved, row.id, entry);
    if (!queue?.length) requests.delete(key);
    const primaryAgent = primaryAgents.get(sessionID);
    const auxiliary =
      owner && event.type === "session.usage.recorded"
        ? {
            id: row.id,
            type: event.type,
            created: row.at,
            data: {
              sessionID,
              source: row.source,
              cost: row.cost,
              tokens: event.data.tokens,
              model: call.model ?? meta?.model,
            },
          }
        : undefined;
    const origin = local(sessionID)
      .then((session) => {
        if (!session) return;
        // The TUI still reads the managed JSONL. Auxiliary events must reach
        // it only after reconciliation, never as cumulative session totals.
        if (auxiliary) {
          try {
            engine?.collect(auxiliary);
          } catch {
            warn("legacy");
          }
        }
        const nartaTask = owner ? null : lookup(sessionID, session.parentID);
        return { session, nartaTask };
      })
      .catch(() => {
        warn("session");
        return undefined;
      });
    writes = writes
      .then(async () => {
        const info = await origin;
        if (!info) {
          if (saved.get(row.id) === entry) saved.delete(row.id);
          return;
        }
        const { session, nartaTask } = info;
        const model = call.model ?? earlier?.model ?? meta?.model;
        const name = modelName(model);
        const { prepared, contextWindow } = meta ?? (await prepare(model));
        const agent =
          call.agent ?? earlier?.agent ?? meta?.agent ?? session.agent ?? null;
        const started =
          row.started ?? earlier?.row.started ?? meta?.started ?? null;
        const output = await run(paths, {
          action: "append",
          rows: [
            {
              task: null,
              assignment: null,
              run: null,
              step: null,
              attempt: null,
              role:
                row.source === "assistant"
                  ? agent
                  : (primaryAgent ?? session.agent ?? agent),
              ...owner,
              ...row,
              sessionID,
              parentID: session.parentID ?? null,
              agent,
              started,
              durationMs: started == null ? null : row.at - started,
              model: name,
              provider: model?.providerID ?? null,
              variant: model?.variant ?? null,
              prepared,
              contextWindow: contextWindow ?? null,
              nartaTask: nartaTask ?? null,
            },
          ],
        });
        if (output && JSON.parse(output).skipped > 0)
          throw new Error("Skipped usage row");
      })
      .catch(() => {
        if (saved.get(row.id) === entry) saved.delete(row.id);
        warn("append");
      });
    if (clarified) reconcile(sessionID);
    return writes;
  }

  const text = { type: "string", minLength: 1 };
  const tool = {
    name: "muagba_cost",
    description:
      "Project usage, including sessions outside plans. Filter or group by dimension; optional detail or CSV.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        task: text,
        assignment: text,
        run: text,
        provider: text,
        variant: text,
        role: text,
        agent: text,
        sessionID: text,
        nartaTask: text,
        model: text,
        peak: text,
        subscription: text,
        groupBy: text,
        from: { type: "integer", description: "Inclusive Unix milliseconds" },
        until: { type: "integer", description: "Exclusive Unix milliseconds" },
        format: { type: "string", enum: ["summary", "detail", "csv"] },
      },
    },
    async execute({ format = "summary", ...filter }: Record<string, unknown>) {
      await writes;
      const history = engine ?? orchestration(join(root, ".opencode"), paths);
      const { usage, parents, warnings, steps } = history.accounting();
      const content = await run(paths, {
        action: "report",
        rows: usage,
        filter,
        parents: Object.fromEntries(parents),
        format,
      });
      if (format !== "csv" && (warnings.length || steps.size)) {
        const result = JSON.parse(content);
        annotateSteps(result.groups, steps);
        if (warnings.length) result.warnings = warnings;
        return { content: JSON.stringify(result) };
      }
      return { content };
    },
  };
  async function monitor(sessions: string[], from: number, rows: unknown[]) {
    await writes;
    return JSON.parse(await run(paths, { action: "monitor", sessions, from, rows })).calls;
  }
  return { request, tool, record, tracker, monitor };
}
