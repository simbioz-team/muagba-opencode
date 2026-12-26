import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { agentDir } from "../config.ts";
import type { inspectGit } from "./git.ts";

export function registeredGateResult(git: ReturnType<typeof inspectGit>) {
  if (git.dirty) return;
  const file = join(git.common, "muagba-gate-green.json");
  if (!existsSync(file) || realpathSync(file) !== file) return;
  // The gate key for a clean tree contains HEAD and an empty porcelain result.
  const key = createHash("sha256")
    .update(git.revision)
    .update("\0")
    .digest("hex");
  const result = JSON.parse(readFileSync(file, "utf8"))?.[key];
  if (typeof result === "number" && result > 0) return result;
}

const execute = promisify(execFile);
const noChecks =
  /^\s*(?:check\.sh:\s*)?(?:изменений нет|нет изменений|no changes(?: to check)?|no (?:applicable checks|checks applicable))\s*[.!]?\s*$/im;

function sawPassingUnittest(output: string) {
  const summaries = /^Ran (\d+) tests? in \d+\.\d+s\r?\n/gm;
  const successful = /^\r?\nOK(?: \(([^\r\n()]+)\))?[ \t]*\r?(?:\n|$)/;
  const verbosePass =
    /^([A-Za-z_]\w*) \((?:[A-Za-z_]\w*\.){2,}\1\) \.\.\. ok[ \t]*\r?$/m;
  let start = 0;
  for (const heading of output.matchAll(summaries)) {
    const [, total] = heading;
    const previous = start;
    start = heading.index + heading[0].length;
    const ran = Number(total);
    const summary = successful.exec(output.slice(start));
    if (!summary || !Number.isSafeInteger(ran) || ran === 0) continue;
    const [, counts] = summary;
    if (counts === undefined) return true;
    const parsed =
      /^(?:skipped=(\d+)(?:, expected failures=(\d+))?|expected failures=(\d+))$/.exec(
        counts,
      );
    if (!parsed) continue;
    const skipped = Number(parsed[1] ?? 0);
    const expectedFailures = Number(parsed[2] ?? parsed[3] ?? 0);
    if (
      Number.isSafeInteger(skipped) &&
      Number.isSafeInteger(expectedFailures) &&
      // Skips can count subtests as well as methods. Use a passed method's
      // verbose result when the totals alone do not prove a pass.
      (ran - skipped > expectedFailures ||
        verbosePass.test(output.slice(previous, heading.index)))
    )
      return true;
  }
  return false;
}

function sawExecutedChecks(output: string) {
  // Recognize positive results, not just a command announcement or a list of skipped hooks.
  return (
    !noChecks.test(output) &&
    (/^.+\.{3,}Passed\s*$/m.test(output) || sawPassingUnittest(output))
  );
}

function trackedState(root: string, index: string, files: string[]) {
  if (!lstatSync(index).isFile() || realpathSync(index) !== index)
    throw new Error("Unbound clone index.");
  const hash = createHash("sha256").update(readFileSync(index));
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const name of files) {
    const file = join(root, name);
    if (
      relative(root, file) !== name ||
      realpathSync(dirname(file)) !== dirname(file)
    )
      throw new Error("Unbound tracked path.");
    const stat = lstatSync(file);
    hash.update(JSON.stringify([name, stat.mode, stat.size]) + "\0");
    if (stat.isSymbolicLink())
      hash.update(readlinkSync(file, { encoding: "buffer" }));
    else if (stat.isFile()) {
      const fd = openSync(file, "r");
      try {
        let count;
        while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0)
          hash.update(buffer.subarray(0, count));
      } finally {
        closeSync(fd);
      }
    } else throw new Error("Unsupported tracked file type.");
  }
  return hash.digest("hex");
}

/** Never run the check command in the caller's checkout or reuse its Git metadata. */
export async function runIsolatedCheck(
  root: string,
  revision: string,
  base: string,
) {
  const result = {
    code: null as number | null,
    changedFiles: 0,
    durationMs: 0,
    statePreserved: undefined as boolean | undefined,
    unavailable: undefined as string | undefined,
  };
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))
    return { ...result, unavailable: "Укажите полный SHA базового коммита." };
  const storage = realpathSync(mkdtempSync(join(tmpdir(), "muagba-check-")));
  const copy = join(storage, "project");
  const home = join(storage, "home");
  const env = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: home,
    TMPDIR: storage,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: storage,
      env,
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    mkdirSync(home);
    git(
      "clone",
      "--no-local",
      "--no-hardlinks",
      "--no-checkout",
      "--template=",
      "-c",
      "core.hooksPath=/dev/null",
      "--",
      root,
      copy,
    );
    git("-C", copy, "remote", "remove", "origin");
    git("-C", copy, "checkout", "--detach", revision);
    const inCopy = (...args: string[]) => git("-C", copy, ...args);
    try {
      inCopy("merge-base", "--is-ancestor", base, revision);
    } catch {
      return {
        ...result,
        unavailable:
          "Базовый SHA не подтверждён как предок проверяемой ревизии.",
      };
    }
    const changed = inCopy(
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      revision,
      "--",
    )
      .split("\0")
      .filter(Boolean);
    result.changedFiles = changed.length;
    if (!changed.length || changed.some((name) => /[\r\n]/.test(name)))
      return {
        ...result,
        unavailable:
          "Область проверки пуста или её невозможно передать штатному лаунчеру.",
      };
    const file = join(agentDir(copy), "check.sh");
    if (!existsSync(file) || realpathSync(file) !== file)
      return {
        ...result,
        unavailable: "Штатный лаунчер не найден в проверяемой ревизии.",
      };
    const index = join(copy, ".git/index");
    const files = inCopy("ls-files", "--cached", "-z")
      .split("\0")
      .filter(Boolean);
    let before;
    try {
      before = trackedState(copy, index, files);
    } catch {
      return {
        ...result,
        unavailable:
          "Не удалось подтвердить исходное состояние отслеживаемых файлов и индекса клона.",
      };
    }
    const paths = join(storage, "changed");
    writeFileSync(paths, changed.join("\n") + "\n", { mode: 0o600 });
    const started = Date.now();
    let observed = false;
    try {
      const { stdout, stderr } = await execute("bash", [file], {
        cwd: copy,
        env: {
          ...env,
          MUAGBA_GATE_EVENT: "SubagentStop",
          MUAGBA_GATE_TIMEOUT: "120",
          MUAGBA_GATE_CHANGED: paths,
          MUAGBA_GATE_BASE: base,
        },
        timeout: 120_000,
        killSignal: "SIGKILL",
        maxBuffer: 2 * 1024 * 1024,
      });
      result.code = 0;
      observed = sawExecutedChecks(`${stdout}\n${stderr}`);
    } catch (error) {
      const execution = error as { code?: number; killed?: boolean };
      result.code = typeof execution.code === "number" ? execution.code : null;
      if (execution.killed) result.unavailable = "Истекло время выполнения.";
      else if (result.code === null || [126, 127].includes(result.code))
        result.unavailable = "Команду не удалось выполнить.";
    }
    result.durationMs = Date.now() - started;
    try {
      result.statePreserved =
        trackedState(copy, index, files) === before &&
        inCopy("rev-parse", "HEAD").trim() === revision;
    } catch {
      result.statePreserved = false;
    }
    if (!result.statePreserved) {
      const stateProblem =
        "После запуска не сохранено исходное состояние отслеживаемых файлов или индекса клона.";
      result.unavailable = result.unavailable
        ? `${stateProblem} ${result.unavailable}`
        : stateProblem;
    } else if (result.code === 0 && !observed)
      result.unavailable =
        "Быстрый профиль пропущен или нет подтверждения выполнения применимых проверок.";
    return result;
  } catch {
    return {
      ...result,
      unavailable:
        "Не удалось создать или проверить независимую копию заданной ревизии.",
    };
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
}
