"""Локальный барьер Git. Не заменяет установленные проектом хуки."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

from branch_rules import (HOOK_BRANCHES, PUBLICATION, PUBLICATION_SCHEMA, check_remote_head, default_file,
                          delivery_target, load, match_branch, project_file, push_protected, RulesError, task_parent)


def install():
    if subprocess.run(["git", "config", "--get", "core.hooksPath"],
                      stdout=subprocess.DEVNULL).returncode == 0:
        raise RulesError("core.hooksPath настроен: подключи delivery_hooks.py вручную")
    common = subprocess.check_output(
        ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], text=True).strip()
    hooks = Path(common) / "hooks"
    hooks.mkdir(exist_ok=True)
    # Хуки общие для всех деревьев. Они должны работать и после удаления
    # checkout установщика или инвалидирования кэша пакета OpenCode.
    lib = hooks / "muagba-delivery"
    lib.mkdir(exist_ok=True)
    for source in (default_file(), PUBLICATION_SCHEMA, PUBLICATION, Path(__file__).with_name("branch_rules.py"), Path(__file__)):
        dest = lib / (HOOK_BRANCHES.name if source == default_file() else source.name)
        shutil.copyfile(source, dest.with_suffix(".tmp"))
        dest.with_suffix(".tmp").replace(dest)
    for kind in ("reference-transaction", "pre-push"):
        hook = hooks / kind
        text = f'#!/bin/sh\nexec python3 "$(dirname "$0")/muagba-delivery/delivery_hooks.py" {kind} "$@"\n'
        if hook.exists() or hook.is_symlink():
            if not hook.is_file() or hook.read_text(errors="replace") != text:
                print(f"{hook} уже установлен: подключи delivery_hooks.py {kind} вручную")
            continue
        with hook.open("x") as f:
            f.write(text)
        hook.chmod(0o755)


def main(args):
    if not project_file(".").is_file():
        return
    rules = load(".", fallback=False)
    if rules.delivery is None:
        return
    if args == ["install"]:
        install()
    elif args[:2] == ["reference-transaction", "prepared"]:
        for line in sys.stdin:
            old, new, ref = line.strip().rsplit(" ", 2)
            if not ref.startswith("refs/heads/") or not new.strip("0"):
                continue
            name = ref[len("refs/heads/"):]
            ok, kind, _ = match_branch(rules, name)
            if ok and kind not in rules.publication["taskKinds"]:
                continue
            if subprocess.run(["git", "show-ref", "--verify", "--quiet", ref]).returncode == 0:
                continue
            if not ok:
                raise RulesError(f"ветка вне схемы: {name}")
            parent = task_parent(rules, name)
            if not parent:
                raise RulesError(f"нет приёмника задачи: {name}")
            base = subprocess.run(["git", "rev-parse", "--verify", "refs/heads/" + parent],
                                  text=True, capture_output=True)
            if base.returncode or base.stdout.strip() != new:
                raise RulesError(f"создай задачу от текущего SHA {parent}")
    elif args[0] == "pre-push":
        scope = rules.publication["prePush"]
        for line in sys.stdin:
            local, sha, ref, old = line.split()
            if not ref.startswith(scope["branchPrefix"]):
                raise RulesError(f"delivery: запрещена публикация {ref} вне веток приёмника")
            name = ref.removeprefix(scope["branchPrefix"])
            if rules.delivery.get("allowUnprotected") and args[1] == rules.delivery.get("remote"):
                if name in push_protected(rules):
                    raise RulesError(f"защищённая ветка: {name}")
                check_remote_head(rules, args[1], name)
                continue
            if (args[1] != rules.delivery.get("remote") or
                    name in push_protected(rules) or not delivery_target(rules, name) or
                    os.environ.get("MUAGBA_PUBLISH") != f"{ref}@{sha}"):
                raise RulesError("публикация только из land или push-branch")
            check_remote_head(rules, args[1], name)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except RulesError as e:
        sys.exit(str(e))
