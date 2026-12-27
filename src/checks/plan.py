"""Выбор и объяснение плана без выполнения проектных команд."""

from fnmatch import fnmatchcase
from pathlib import PurePosixPath
import re
import subprocess


NON_UTF8 = re.compile(r"[\udc80-\udcff]")
PR_EVENTS = ("merge_to_develop", "merge_to_main")
CODE_KINDS = ("lint", "types", "test", "browser")
SHA = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})\Z")


def git(root, *args, timeout=None):
    return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.PIPE, timeout=timeout)


def revision(root, ref, kind="commit"):
    return git(root, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{{kind}}}").decode().strip()


def comparison_revision(root, ref, allow_unavailable):
    try:
        return revision(root, ref)
    except subprocess.CalledProcessError:
        if not allow_unavailable:
            raise
    try:
        # Older hooks provide the ID of the previously checked tree, not a commit.
        return revision(root, ref, "tree")
    except subprocess.CalledProcessError:
        return None


def pr_candidate(root, event, base, head, base_branch=None):
    if event not in PR_EVENTS or not base or not SHA.fullmatch(base) or not SHA.fullmatch(head):
        raise ValueError("Кандидат PR требует событие слияния и полные SHA базы и головы")
    candidate, *parents = git(root, "rev-list", "--parents", "-1", "HEAD").decode().split()
    if candidate == head:
        git(root, "merge-base", "--is-ancestor", base, head)
    elif parents != [base, head]:
        raise ValueError(f"HEAD {candidate} не является кандидатом слияния {base} и {head}")
    if git(root, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"):
        raise ValueError("Проверка кандидата PR требует чистое рабочее дерево")
    if base_branch is not None:
        ref = f"refs/heads/{base_branch}"
        git(root, "check-ref-format", ref)
        current = git(root, "ls-remote", "--refs", "--exit-code", "origin", ref, timeout=30).split()
        if current != [base.encode(), ref.encode()]:
            raise ValueError(f"База PR {base_branch} изменилась: нужен новый кандидат слияния")
    return candidate


def check_paths(check, root, tracked):
    internal = set()
    external = bool(check.get("inputs", {}).get("env"))
    for filename in check.get("inputs", {}).get("files", []):
        path = PurePosixPath(filename)
        if path.is_absolute() or ".." in path.parts or not path.parts:
            external = True
            continue
        internal.add(str(path))
        if root is not None:
            try:
                target = (root / path).resolve().relative_to(root).as_posix()
            except (OSError, ValueError, RuntimeError):
                external = True
            else:
                internal.add(target)
                # The final target alone cannot explain changes to links along the way.
                external |= target != str(path) or target not in tracked
    return check.get("paths", []), internal, external


def check_kind(check):
    if "kind" in check:
        return check["kind"]
    # Старые YAML-профили не размечали стандартные тулзы и цели.
    command = check.get("command", [])
    tools = {PurePosixPath(token).name for token in command[:1]}
    if tools & {"python", "python3", "uv", "npm", "npx", "make", "just", "go", "cargo"}:
        tools.update(command[1:3])
    for kind, known in (
        ("types", {"tsc", "typecheck", "mypy", "pyright"}),
        ("lint", {"lint", "ruff", "eslint", "flake8", "clippy"}),
        ("test", {"test", "test:unit", "pytest", "jest", "vitest"}),
        ("browser", {"playwright", "cypress"}),
    ):
        if tools & known:
            return kind
    return None


def decisions(configuration, event, level=None, changed=None, root=None):
    rule = configuration["readiness" if level else "workflow"][level or event]
    group = rule["group"]
    scope = "all" if level else rule["scope"]
    members = configuration["groups"][group]
    checks = configuration["checks"]
    tracked = set()
    if root is not None and any(checks[name].get("inputs", {}).get("files") for name in members):
        tracked = set(git(root, "ls-files", "-z", "--cached").decode("utf-8", errors="surrogateescape").split("\0"))
    items = [(name, *check_paths(checks[name], root, tracked)) for name in members]

    def covers(path, masks, files):
        return path in files or any(fnmatchcase(path, mask) for mask in masks)

    full = None
    if scope == "all":
        full = "all"
    elif changed is None:
        full = "unknown-comparison"
    elif any(NON_UTF8.search(path) or not any(covers(path, masks, files) for _, masks, files, _ in items)
             for path in changed):
        full = "unknown-path"
    entries = []
    for name, masks, files, external in items:
        matched = [path for path in (changed or []) if covers(path, masks, files)]
        if full:
            reason = full
        elif external:
            reason = "unproven-input"
        elif not masks:
            reason = "always"
        else:
            reason = "affected" if matched else "not-affected"
        entries.append({
            "check": name,
            "selected": reason != "not-affected",
            "reason": reason,
            "matched": matched,
            "requires": checks[name].get("requires", []),
            "kind": check_kind(checks[name]),
        })
    return group, scope, entries


def select_checks(configuration, event, changed=None):
    return [entry["check"] for entry in decisions(configuration, event, changed=changed)[2] if entry["selected"]]
