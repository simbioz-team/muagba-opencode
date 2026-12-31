"""Локальная интеграция и публикация проверенных партий."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from branch_rules import check_remote_head, delivery_target, load, push_protected, RulesError, RulesNotFound, task_parent
from worktree_include import prepare_env, roots


def git(*args, cwd=None):
    return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()


def require(ok, message):
    if not ok:
        raise RulesError(message)


def clean(path, sha):
    require(git("rev-parse", "HEAD", cwd=path) == sha and
            not git("status", "--porcelain", cwd=path), f"{path}: дерево изменилось")


def check(path, sha, store, ready=False, base=None):
    clean(path, sha)
    env = os.environ.copy()
    for key in ("MUAGBA_GATE_CHANGED", "MUAGBA_GATE_BASE", "MUAGBA_GATE_EVENT", "MUAGBA_CHECK_RESUME"):
        env.pop(key, None)
    cmd = ["./.opencode/check.sh"]
    if ready:
        cmd.append("--ready")
    else:
        env["MUAGBA_GATE_EVENT"] = "SubagentStop"
    with tempfile.NamedTemporaryFile(dir=store, prefix="paths-") as changed:
        if base:
            subprocess.run(["git", "diff", "--no-renames", "--name-only", base, sha],
                           stdout=changed, check=True)
            env.update(MUAGBA_GATE_CHANGED=changed.name, MUAGBA_GATE_BASE=base)
        with tempfile.NamedTemporaryFile(dir=store, prefix="gate-", delete=False) as log:
            result = subprocess.run(cmd, cwd=path, env=env, stdout=log, stderr=subprocess.STDOUT)
    with open(log.name, encoding="utf-8", errors="replace") as report:
        skipped = any(
            line.rstrip() == "Нет настроенных проверок."
            or (line.startswith("check.sh: проверка кода ещё не настроена ") and line.rstrip().endswith("гейта нет."))
            or (line.startswith("==> ") and line.rstrip().endswith("(пропущено: зелёное в прошлом прогоне)"))
            for line in report
        )
    if result.returncode or skipped:
        print(Path(log.name).read_bytes()[-6000:].decode(errors="replace"), file=sys.stderr)
        raise RulesError(f"Проверка {sha} не прошла: {log.name}")
    Path(log.name).unlink()
    clean(path, sha)


def verify_candidate(sha, store, base):
    # Не менять checkout координатора до успешной проверки сочетания.
    path = Path(tempfile.mkdtemp(prefix="muagba-land-")) / "candidate"
    git("worktree", "add", "--detach", "-q", str(path), sha)
    try:
        prepare_env(path, Path.cwd())
        if (path / ".opencode/worktree-setup").is_file():
            pair = roots(path)
            require(pair, "Не удалось определить основной каталог Git для подготовки кандидата")
            subprocess.run(["bash", ".opencode/worktree-setup"], cwd=path, check=True,
                           env={**os.environ, "MUAGBA_MAIN_CHECKOUT": str(pair[1]),
                                "MUAGBA_WORKTREE": str(path)})
        check(path, sha, store, base=base)
    finally:
        git("worktree", "remove", str(path))
        path.parent.rmdir()


def remote_head(remote, ref):
    rows = git("ls-remote", "--refs", remote, ref).split()
    return rows[0] if rows else None


def integrate(rules, target, branches, state, head, store, dry):
    accepted = {}
    candidate = head
    for item in branches:
        branch, sep, reviewed = item.partition("@")
        require(task_parent(rules, branch) == target, f"чужая задача: {branch}")
        sha = git("rev-parse", "--verify", "refs/heads/" + branch)
        require(sep and sha == reviewed, f"нужен {branch}@<полный SHA ревью>")
        require(branch not in accepted, f"повтор задачи {branch}")
        if state["tasks"].get(branch) == sha:
            continue
        require(git("rev-list", "--count", head + ".." + sha) != "0", "задача уже в приёмнике")
        base = git("merge-base", head, sha)
        previous = state["tasks"].get(branch)
        require(base == previous or base in git("rev-list", "--first-parent", head).splitlines(),
                "чужая основа задачи")
        if not dry:
            verify_candidate(sha, store, base)
        tree = git("merge-tree", "--write-tree", candidate, sha)
        candidate = git("commit-tree", tree, "-p", candidate, "-p", sha,
                        "-m", f"Integrate {branch} at {sha}")
        accepted[branch] = sha
    if accepted and not dry:
        if len(accepted) > 1 or git("rev-parse", candidate + "^{tree}") != git(
                "rev-parse", next(iter(accepted.values())) + "^{tree}"):
            verify_candidate(candidate, store, head)
    return candidate, accepted


def deliver(rules, target, branches, final, dry):
    config = rules.delivery
    require(delivery_target(rules, target) and git("branch", "--show-current") == target,
            "запусти из дерева разрешённого приёмника")
    remote = config.get("remote")
    remotes = git("remote").splitlines() if remote else []
    if not remotes:
        remote = None
    limit = config.get("pushEveryTasks", rules.publication["pushEveryTasks"])
    ref = "refs/heads/" + target
    store = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir")) / "muagba-delivery"
    store.mkdir(exist_ok=True)
    path = store / (hashlib.sha256(target.encode()).hexdigest() + ".json")

    def save():
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        tmp.replace(path)

    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        head = git("rev-parse", ref)
        clean(".", head)
        state = json.loads(path.read_text()) if path.exists() else {"tasks": {}, "published": []}
        # Запись до ff позволяет восстановиться после остановки между Git и JSON.
        if "pending" in state:
            pending = state.pop("pending")
            if head == pending["sha"]:
                state["tasks"].update(pending["tasks"])
                state["checked"] = head
            else:
                require(head == pending["old"], "неоднозначное состояние незавершённого land")
        if state.get("checked"):
            git("merge-base", "--is-ancestor", state["checked"], head)
        tasks = {item.partition("@")[0] for item in branches}
        pending = (set(state["tasks"]) | tasks) - set(state["published"])
        require(not remote or len(pending) <= limit,
                f"порог {limit}: раздели группу у границы публикации")
        publish = remote and (final or len(pending) >= limit)
        if publish:
            require(remote in remotes, f"нет remote {remote}")
            require(target not in push_protected(rules), f"публикация {target} запрещена")
            check_remote_head(rules, remote, target)
            require(git("remote", "get-url", "--push", "--all", remote).count("\n") == 0,
                    "ожидался один push URL")
        candidate, accepted = integrate(rules, target, branches, state, head, store, dry)
        if dry:
            print(f"{target}: {len(pending)}/{limit}, кандидат {candidate}")
            return
        if accepted:
            clean(".", head)
            require(git("branch", "--show-current") == target, "приёмник сменился")
            state["pending"] = {"old": head, "sha": candidate, "tasks": accepted}
            save()
            git("merge", "--ff-only", candidate)
            clean(".", candidate)
            head = candidate
            state.pop("pending")
            state["tasks"].update(accepted)
            state["checked"] = head
        save()
        print(f"{target} {head}: влито {len(accepted)}, не опубликовано {len(pending)}")
        if final and state.get("ready") != head:
            state["finalizing"] = head
            save()
            prepare_env(Path.cwd(), Path.cwd())
            check(".", head, store, ready=True)
            state["ready"] = head
            state.pop("finalizing")
            save()
        require(state.get("finalizing") != head, "финальная проверка не прошла, повтори --final")
        if not publish:
            return
        require(state["tasks"], "нет принятых задач")
        require(state.get("checked") == head or state.get("ready") == head, "нет проверки публикуемого SHA")
        clean(".", head)
        if remote_head(remote, ref) != head:
            subprocess.run(["git", "push", "--no-follow-tags", remote, f"{head}:{ref}"],
                           env={**os.environ, "MUAGBA_PUBLISH": f"{ref}@{head}"}, check=True)
            require(remote_head(remote, ref) == head, "remote не подтвердил SHA")
        state["published"] = list(state["tasks"])
        state["pushed"] = head
        save()
        print(f"{remote}/{target}: подтверждён {head}")


def legacy_push(rules):
    remote = rules.publication["defaultRemote"]
    branch = git("branch", "--show-current")
    check_remote_head(rules, remote, branch)
    require(branch and branch not in push_protected(rules),
            f"push-branch: {branch} — нужна рабочая ветка")
    ref = "refs/heads/" + branch
    subprocess.run(["git", "push", "--no-follow-tags", "-u", remote, f"{ref}:{ref}"], check=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--push-branch", action="store_true")
    parser.add_argument("--final", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("target", nargs="?")
    parser.add_argument("branches", nargs="*")
    args = parser.parse_args()
    try:
        rules = load(".", fallback=args.push_branch)
        if args.push_branch:
            require(not args.target and not args.branches and not args.dry_run, "push-branch: лишние аргументы")
            if rules.delivery is None:
                require(not args.final, "--final требует delivery")
                legacy_push(rules)
                return 0
        if rules.delivery is None:
            return 3
        deliver(rules, args.target or git("branch", "--show-current"), args.branches,
                args.final, args.dry_run)
    except (OSError, ValueError, subprocess.CalledProcessError, RulesError, RulesNotFound) as error:
        print(f"delivery: {error}", file=sys.stderr)
        if isinstance(error, subprocess.CalledProcessError) and error.stdout:
            print(error.stdout[-2000:], file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
