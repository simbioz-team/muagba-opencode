import { execFileSync } from "node:child_process";

export function diagnosticGit(root: string, ...args: string[]) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" } as NodeJS.ProcessEnv;
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ])
    delete env[key];
  return execFileSync(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 },
  ).trim();
}

export function inspectGit(root: string) {
  const revision = diagnosticGit(root, "rev-parse", "--verify", "HEAD");
  const top = diagnosticGit(root, "rev-parse", "--show-toplevel");
  const directory = diagnosticGit(root, "rev-parse", "--absolute-git-dir");
  const common = diagnosticGit(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const branch = diagnosticGit(root, "branch", "--show-current");
  const dirty =
    diagnosticGit(
      root,
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ) !== "";
  return { revision, top, directory, common, branch, dirty };
}
