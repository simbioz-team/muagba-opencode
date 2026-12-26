#!/usr/bin/env python3
"""Runtime paths shared by the OpenCode plugin and standalone hooks."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def git(root: Path, *args: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE")}
    return subprocess.run(
        ["git", "-C", str(root), *args], stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, check=False, env=env,
    )


def legacy_logs(root: Path) -> tuple[Path, Path]:
    return (root / ".opencode/logs", root / ".claude/logs")


def legacy_dir(root: Path) -> Path:
    opencode, claude = legacy_logs(root)
    if not opencode.parent.is_dir() and claude.is_dir():
        return claude
    return opencode


def storage_path(path: Path) -> Path:
    if path.resolve() != path:
        raise OSError(f"{path}: symlink in runtime storage path")
    return path


def configured(root: Path, directory: str, in_git: bool) -> bool:
    """Do not introduce worktree files unless the project has opted in."""
    manifest = root / ".muagba/manifest.json"
    target = root / ".muagba" / directory
    return (manifest.is_file() and manifest.resolve() == manifest
            and target.resolve() == target
            and (not in_git or git(root, "check-ignore", "-q", f".muagba/{directory}/").returncode == 0))


class RuntimePaths:
    def __init__(self, cwd: str | Path):
        root = Path(cwd).resolve()
        top = git(root, "rev-parse", "--show-toplevel")
        common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
        git_metadata = top.returncode != 0 and common.returncode == 0 and common.stdout
        in_git = top.returncode == 0 or bool(git_metadata)
        if top.returncode == 0:
            self.tree = Path(top.stdout.decode().removesuffix("\n")).resolve()
        elif git_metadata:
            self.tree = root
        else:
            self.tree = next((d for d in (root, *root.parents) if (d / ".opencode").is_dir() or
                              (d / ".muagba/manifest.json").is_file()), root)
        if in_git:
            result = git(self.tree, "worktree", "list", "--porcelain", "-z")
            fields = result.stdout.decode().split("\0")
            trees = [Path(f.removeprefix("worktree ")).resolve() for f in fields if f.startswith("worktree ")]
            if result.returncode or not trees or common.returncode or not common.stdout:
                # Never silently fall back to writing shared data into a removable tree.
                raise OSError(f"{self.tree}: cannot resolve primary Git worktree")
            self.common = Path(common.stdout.decode().removesuffix("\n")).resolve()
        else:
            trees = [self.tree]
            self.common = None
        self.project = trees[0]
        self.trees = list(dict.fromkeys(trees))
        self.legacy = list(dict.fromkeys(d for tree in trees for d in legacy_logs(tree)))
        self.shared = configured(self.project, "runtime", in_git)
        self.local = configured(self.tree, "runtime", in_git)
        self.local_settings = self.project / ".muagba/local"

    def shared_file(self, category: str, name: str) -> Path:
        base = self.project / ".muagba/runtime" / category if self.shared else legacy_dir(self.project)
        return base / name

    def journal(self, name: str = "agents.jsonl", *, enabled: bool = False) -> Path | None:
        if enabled or self.shared or any(p.is_dir() for root in (self.project, self.tree) for p in legacy_logs(root)):
            path = self.shared_file("logs", name)
            if path.resolve() == path:
                return path
        return None

    def candidates(self, category: str, name: str) -> list[Path]:
        paths = [self.shared_file(category, name)]
        paths.extend(tree / ".muagba/runtime" / category / name for tree in self.trees)
        paths.extend(d / name for d in self.legacy)
        return list(dict.fromkeys(paths))

    def history(self, category: str, name: str) -> list[Path]:
        return [p for p in self.candidates(category, name) if p.resolve() == p]

    def execution(self) -> tuple[Path, list[Path]]:
        name = "execution.json"
        # A durable legacy state is still the authoritative file, with its
        # existing per-file lock as well as the new repository-wide lock.
        candidates = [d / name for d in legacy_logs(self.project)]
        file = next((p for p in candidates if p.exists() or p.with_suffix(".json.lock").exists()),
                    self.shared_file("orchestration", name))
        return file, [p for p in self.candidates("orchestration", name) if p != file]

    def check_reports(self, revision: str) -> Path:
        if self.local:
            if not revision:
                revision = git(self.tree, "rev-parse", "--verify", "HEAD").stdout.decode().strip()
            if len(revision) not in (40, 64) or any(c not in "0123456789abcdef" for c in revision):
                revision = "unborn"
            path = self.tree / ".muagba/runtime/checks" / revision
        else:
            path = legacy_dir(self.tree) / "gate"
        return storage_path(path)

    def session_progress(self, sid: str, scan: bool = False) -> Path:
        if not sid or not all(c.isascii() and (c.isalnum() or c in "_-") for c in sid):
            raise ValueError("Invalid session id")
        if self.local:
            return storage_path(self.tree / ".muagba/runtime/sessions" / sid /
                                ("scan.json" if scan else "progress.json"))
        return storage_path(legacy_dir(self.tree) / "progress" / (f"{sid}.scan.json" if scan else f"{sid}.json"))

    def progress_history(self, sid: str, origin: Path) -> list[Path]:
        paths = [self.session_progress(sid), self.tree / ".muagba/runtime/sessions" / sid / "progress.json"]
        dirs = [*legacy_logs(self.tree)]
        if origin != self.tree and origin in self.trees:
            dirs.extend(legacy_logs(origin))
        return list(dict.fromkeys([*paths, *(d / "progress" / f"{sid}.json" for d in dirs)]))

    def execution_paths(self) -> dict:
        execution, other_executions = self.execution()
        return {
            "execution": execution,
            "otherExecutions": other_executions,
            "usage": self.shared_file("usage", "usage.jsonl"),
            "usageHistory": self.candidates("usage", "usage.jsonl"),
        }

    def plugin_paths(self) -> dict:
        return {
            **self.execution_paths(),
            "journal": self.journal(),
            # An explicitly deferred night action enables its legacy report,
            # without activating ordinary logging for an unconfigured project.
            "morning": self.journal("morning.md", enabled=True),
            "project": self.project,
            "localSettings": self.local_settings,
            "commonLock": self.common / "muagba-orchestration.lock" if self.common else None,
        }


def has_project_history(tree: Path) -> bool:
    """A legacy tree with non-rebuildable project data is not disposable."""
    for d in legacy_logs(tree):
        for name in ("agents.jsonl", "usage.jsonl", "execution.json", "execution.json.lock",
                     "morning.md", "worktree-clean.log", "compact"):
            path = d / name
            if path.is_symlink() or (path.is_dir() and any(path.iterdir())) or (
                path.is_file() and path.stat().st_size
            ):
                return True
    for category in ("logs", "usage", "orchestration"):
        d = tree / ".muagba/runtime" / category
        if d.is_symlink() or (d.is_dir() and any(d.iterdir())):
            return True
    local_settings = tree / ".muagba/local"
    return local_settings.is_symlink() or (local_settings.is_dir() and any(local_settings.iterdir()))


def append_journal(root: str | Path, record: dict) -> None:
    try:
        path = RuntimePaths(root).journal()
        if path is not None:
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with path.open("ab", buffering=0) as stream:
                stream.write((json.dumps(record, ensure_ascii=False) + "\n").encode())
    except OSError:
        pass  # An optional journal cannot break its hook.


def shared_history(cwd: str | Path, name: str = "agents.jsonl") -> list[Path]:
    return [p for p in RuntimePaths(cwd).history("logs", name) if p.is_file()]


def journal_records(cwd: str | Path, tail_bytes: int = 0):
    for path in shared_history(cwd):
        try:
            with path.open("rb") as stream:
                if tail_bytes:
                    stream.seek(0, 2)
                    stream.seek(max(0, stream.tell() - tail_bytes))
                for line in stream:
                    try:
                        record = json.loads(line.decode("utf-8", "replace"))
                    except ValueError:
                        continue
                    if isinstance(record, dict):
                        yield record
        except FileNotFoundError:
            continue  # A legacy worktree can disappear between discovery and open.


def main() -> None:
    action, cwd, *args = sys.argv[1:]
    paths = RuntimePaths(cwd)
    if action == "plugin":
        print(json.dumps(paths.plugin_paths(), default=str))
    elif action == "execution":
        print(json.dumps(paths.execution_paths(), default=str))
    elif action == "compaction":
        path = paths.journal("compact")
        print(json.dumps(str(path) if path is not None else None))
    elif action == "check-reports":
        print(json.dumps(str(paths.check_reports(*args))))
    elif action == "journal":
        path = paths.journal(*args)
        if path is not None:
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            print(path)


if __name__ == "__main__":
    main()
