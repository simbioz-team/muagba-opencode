"""Выбор и объяснение плана без выполнения проектных команд."""

from fnmatch import fnmatchcase
from pathlib import PurePosixPath
import re
import subprocess


NON_UTF8 = re.compile(r"[\udc80-\udcff]")
PR_EVENTS = ("merge_to_develop", "merge_to_main")
SHA = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})\Z")


def git(root, *args):
    return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.PIPE)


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


def pr_candidate(root, event, base, head):
    if event not in PR_EVENTS or not base or not SHA.fullmatch(base) or not SHA.fullmatch(head):
        raise ValueError("Кандидат PR требует событие слияния и полные SHA базы и головы")
    candidate, *parents = git(root, "rev-list", "--parents", "-1", "HEAD").decode().split()
    if candidate == head:
        git(root, "merge-base", "--is-ancestor", base, head)
    elif parents != [base, head]:
        raise ValueError(f"HEAD {candidate} не является кандидатом слияния {base} и {head}")
    if git(root, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"):
        raise ValueError("Проверка кандидата PR требует чистое рабочее дерево")
    return candidate


def check_paths(check):
    internal = set()
    external = bool(check.get("inputs", {}).get("env"))
    for filename in check.get("inputs", {}).get("files", []):
        path = PurePosixPath(filename)
        if path.is_absolute() or ".." in path.parts or not path.parts:
            external = True
        else:
            internal.add(str(path))
    return check.get("paths", []), internal, external


def decisions(configuration, event, level=None, changed=None):
    rule = configuration["readiness" if level else "workflow"][level or event]
    group = rule["group"]
    scope = "all" if level else rule["scope"]
    items = [(name, *check_paths(configuration["checks"][name])) for name in configuration["groups"][group]]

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
            reason = "external-input"
        elif not masks:
            reason = "always"
        else:
            reason = "affected" if matched else "not-affected"
        entries.append({
            "check": name,
            "selected": reason != "not-affected",
            "reason": reason,
            "matched": matched,
            "requires": configuration["checks"][name].get("requires", []),
            "kind": configuration["checks"][name].get("kind"),
        })
    return group, scope, entries


def select_checks(configuration, event, changed=None):
    return [entry["check"] for entry in decisions(configuration, event, changed=changed)[2] if entry["selected"]]
