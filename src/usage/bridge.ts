import { execFile } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseConfiguration,
  validateConfiguration,
} from "../configuration/index.ts";
import type { RuntimePaths } from "../shared/runtime-paths.ts";

const script = fileURLToPath(new URL("./ledger.py", import.meta.url));
const task = /T-[1-9]\d*/;
const exactTask = new RegExp(`^${task.source}$`);
const taskInText = new RegExp(`\\b${task.source}\\b`, "g");
const text = { type: "string", pattern: "\\S" };
const money = { type: "number", minimum: 0 };
const ms = { type: "integer", minimum: 0 };
const clock = { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" };
function object<T extends Record<string, unknown>>(
  properties: T,
  required: string[] = [],
) {
  return { type: "object", properties, required, additionalProperties: false };
}
const rate = object(
  {
    input: money,
    output: money,
    reasoning: money,
    cache: object({ read: money, write: money }),
    tier: object(
      { type: { const: "context" }, size: { type: "integer", minimum: 1 } },
      ["size"],
    ),
  },
  ["input", "output"],
);
const modelID = { type: "string", pattern: "^[^/#\\s]+/[^#\\s]+$" };
const plan = {
  ...object({
    apiModel: modelID,
    subscription: text,
    monthlyUSD: money,
    free: { type: "boolean" },
    cost: { type: "array", minItems: 1, items: rate },
    peak: object(
      {
        timezone: text,
        start: clock,
        end: clock,
        days: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "integer", minimum: 1, maximum: 7 },
        },
        multiplier: { type: "number", exclusiveMinimum: 0, default: 1 },
      },
      ["timezone", "start", "end", "days"],
    ),
  }),
  not: {
    anyOf: [
      { required: ["apiModel", "cost"] },
      {
        required: ["free"],
        properties: { free: { const: true } },
        anyOf: [{ required: ["apiModel"] }, { required: ["cost"] }],
      },
    ],
  },
};
const schema = {
  $id: "urn:muagba:usage:1",
  ...object({
    maxAgeDays: { type: "number", exclusiveMinimum: 0, default: 7 },
    plans: {
      type: "object",
      propertyNames: modelID,
      additionalProperties: plan,
    },
    bindings: {
      type: "array",
      items: object(
        {
          sessionID: text,
          from: ms,
          until: ms,
          nartaTask: { type: "string", pattern: exactTask.source },
          assignment: text,
        },
        ["sessionID", "from", "nartaTask"],
      ),
    },
  }),
};

type Binding = {
  sessionID: string;
  from: number;
  until?: number;
  nartaTask: string;
  assignment?: string;
};
type Settings = {
  maxAgeDays: number;
  bindings?: Binding[];
  plans?: Record<
    string,
    {
      peak?: { timezone: string; start: string; end: string };
      cost?: {
        tier?: { size: number };
        input: number;
        output: number;
        reasoning?: number;
        cache?: { read?: number; write?: number };
      }[];
    }
  >;
};

// Linux openat equivalent: pin each parent while opening the next component.
function optionalFile(file: string) {
  const parts = file.split("/").filter(Boolean);
  let fd: number | undefined;
  try {
    for (const [i, part] of parts.entries()) {
      const base = fd === undefined ? "" : `/proc/self/fd/${fd}`;
      const flags =
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const next = openSync(
        `${base}/${part}`,
        flags | (i + 1 < parts.length ? constants.O_DIRECTORY : 0),
      );
      if (fd !== undefined) closeSync(fd);
      fd = next;
    }
    if (fd === undefined || !fstatSync(fd).isFile())
      throw new Error("ожидается обычный файл");
    return readFileSync(fd, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new Error(`${file}: /: ${error.message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function settings(file: string): Settings {
  const values = {
    maxAgeDays: schema.properties.maxAgeDays.default,
    ...parseConfiguration(optionalFile(file), file),
  };
  validateConfiguration(values, schema, file);
  const config: Settings = values;
  for (const [i, binding] of (config.bindings ?? []).entries()) {
    if (binding.until !== undefined && binding.until <= binding.from) {
      throw new Error(`${file}: /bindings/${i}/until: должно быть позже from`);
    }
  }
  for (const [key, { peak, cost }] of Object.entries(config.plans ?? {})) {
    const path = `${file}: /plans/${key}`;
    if (peak) {
      if (peak.start === peak.end)
        throw new Error(`${path}/peak/end: совпадает с start`);
      try {
        new Intl.DateTimeFormat("en", { timeZone: peak.timezone });
      } catch {
        throw new Error(`${path}/peak/timezone: неизвестная зона`);
      }
    }
    if (cost) {
      const thresholds = new Set(cost.map((r) => r.tier?.size ?? 0));
      if (!thresholds.has(0) || thresholds.size !== cost.length) {
        throw new Error(
          `${path}/cost: нужны базовый тариф и уникальные пороги`,
        );
      }
      if (
        !cost.some(
          (r) =>
            r.input ||
            r.output ||
            r.reasoning ||
            r.cache?.read ||
            r.cache?.write,
        )
      ) {
        throw new Error(
          `${path}/cost: для бесплатной модели укажите free: true`,
        );
      }
    }
  }
  return config;
}

function bind(row: Record<string, unknown>, bindings: Binding[]) {
  const tasks = new Set(
    typeof row.task === "string" ? row.task.match(taskInText) : [],
  );
  if (tasks.size)
    return { ...row, nartaTask: tasks.size === 1 ? [...tasks][0] : null };
  const at = row.started ?? row.at;
  const active = bindings.filter(
    (b) =>
      (b.sessionID === row.sessionID || b.sessionID === row.parentID) &&
      typeof at === "number" &&
      b.from <= at &&
      (b.until === undefined || at < b.until),
  );
  const match = active.length === 1 ? active[0] : undefined;
  const tracked =
    !active.length &&
    row.task == null &&
    typeof row.nartaTask === "string" &&
    exactTask.test(row.nartaTask)
      ? row.nartaTask
      : null;
  return {
    ...row,
    nartaTask: match?.nartaTask ?? tracked,
    assignment: row.assignment ?? match?.assignment ?? null,
  };
}

export async function ledger(
  paths: RuntimePaths,
  request: Record<string, unknown>,
  { strictConfig = false }: { strictConfig?: boolean } = {},
): Promise<string> {
  let config: Settings;
  try {
    config = settings(resolve(paths.localSettings, "usage.yaml"));
  } catch (error) {
    // Only prepare can use the network. Never infer prices from stale settings.
    if (strictConfig || request.action === "prepare") throw error;
    console.warn(error.message);
    config = { maxAgeDays: 0 };
  }
  const { bindings = [], ...pricing } = config;
  const rows =
    request.action === "append" && Array.isArray(request.rows)
      ? request.rows.map((row) => bind(row, bindings))
      : request.rows;
  const input = JSON.stringify({ ...request, rows, config: pricing });
  const database = resolve(dirname(paths.usage), "usage.sqlite3");
  return new Promise((accept, reject) => {
    const child = execFile(
      "python3",
      ["-I", script, database],
      {
        encoding: "utf8",
        timeout: 45_000,
        killSignal: "SIGKILL",
        maxBuffer: 128 << 20,
      },
      (error, stdout) => (error ? reject(error) : accept(stdout)),
    );
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}
