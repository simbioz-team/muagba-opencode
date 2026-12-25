import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { agentDir } from "../config.ts";
import { diagnosticGit, inspectGit } from "./git.ts";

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
const noChanges =
  /^\s*(?:check\.sh:\s*)?(?:изменений нет|нет изменений|no changes(?: to check)?)\s*[.!]?\s*$/im;

/** Never run the check command in the caller's checkout or reuse its Git metadata. */
export async function runIsolatedCheck(root: string, revision: string) {
  const storage = mkdtempSync(join(tmpdir(), "muagba-check-"));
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
    const changed = diagnosticGit(
      copy,
      "diff-tree",
      "--root",
      "--no-commit-id",
      "-r",
      "--name-only",
      "-z",
      revision,
    )
      .split("\0")
      .filter(Boolean);
    const skipped = {
      ok: true,
      skipped: true,
      timedOut: false,
      code: 0,
      durationMs: 0,
      changedFiles: changed.length,
    };
    if (!changed.length || changed.some((name) => /[\r\n]/.test(name)))
      return skipped;
    const file = join(agentDir(copy), "check.sh");
    if (!existsSync(file) || realpathSync(file) !== file) return skipped;
    const paths = join(storage, "changed");
    writeFileSync(paths, changed.join("\n") + "\n", { mode: 0o600 });
    const started = Date.now();
    try {
      const { stdout, stderr } = await execute("bash", [file], {
        cwd: copy,
        env: {
          ...env,
          MUAGBA_GATE_EVENT: "SubagentStop",
          MUAGBA_GATE_TIMEOUT: "120",
          MUAGBA_GATE_CHANGED: paths,
        },
        timeout: 120_000,
        killSignal: "SIGKILL",
        maxBuffer: 2 * 1024 * 1024,
      });
      return {
        ...skipped,
        durationMs: Date.now() - started,
        skipped:
          noChanges.test(`${stdout}\n${stderr}`) ||
          inspectGit(copy).revision !== revision,
      };
    } catch (error) {
      const execution = error as { code?: number; killed?: boolean };
      return {
        ...skipped,
        ok: false,
        skipped: false,
        timedOut: execution.killed === true,
        code: typeof execution.code === "number" ? execution.code : 127,
        durationMs: Date.now() - started,
      };
    }
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
}
