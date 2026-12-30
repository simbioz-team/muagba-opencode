#!/usr/bin/env python3
"""PreToolUse (Bash): пуш, PR и слияние без вопроса — только для веток фич.

Единственный проверяющий веток MUAGBA. Схема и условия публикации
берутся из `.opencode/branch-rules.json` проекта.

Что делает:
- git push в защищённые ветки — deny; непроверенное назначение — ask;
- gh pr create — allow, только при явном --base <BASE> и head — ветке фичи;
- gh pr merge — allow, только если PR на хостинге идёт из ветки фичи в BASE;
  --admin — ask.
Разрешение выдаётся лишь одиночной команде — без &&, ||, ;, |, фонового
&, скобок, подстановок, перенаправлений и обёрток вроде `bash -c`: иначе
allow протащил бы соседнюю команду. Составная команда с пушем или PR
запрещается с подсказкой «выполни по отдельности»: вопрос человеку в
автономной работе висит до утра. Остальное хук не решает — оно идёт
обычным путём прав.

Команда делится на простые оболочечным лексером (shlex с
punctuation_chars), а не поиском слов по строке. Поиск по строке ошибался
в обе стороны (нашёл ревьюер narta): `git status && grep push docs`
запрещался как пуш, а `git push … & rm -rf x` — фоновый `&` не считался
разделителем — разрешался целиком. Глобальные флаги (`git -C путь`,
`gh -R репо`) и путь к программе (`/usr/bin/git`) пуш не прячут.

Как включить:
Укажи защищённые ветки в `protected` и адрес PR в `delivery.base`.
Без проектного файла сохраняется только старый запрет явного пуша
в `main` / `develop`; остальные решения остаются за обычными правами.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path
from branch_rules import (Rules, RulesError, RulesNotFound, check_remote_head, explicit_destinations,
                          load, match_branch, protected_destinations)

# Подстановка выполняется и внутри двойных кавычек — лексер её не видит.
SUBST = ("`", "$(")
OPERATOR = set("();<>|&")
WRAPPERS = {"bash", "sh", "zsh", "dash"}
PREFIXES = {"env", "command", "exec", "nohup", "time"}
GIT_VALUE_OPTS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"}


def decision(kind: str, reason: str) -> dict:
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                   "permissionDecision": kind, "permissionDecisionReason": reason}}


def current_branch(cwd: str | None) -> str | None:
    out = subprocess.run(["git", "branch", "--show-current"], cwd=cwd, capture_output=True, text=True)
    return out.stdout.strip() or None


def is_work_branch(branch: str | None, rules: Rules) -> bool:
    matched, kind, _ = match_branch(rules, branch or "")
    return matched and kind != "protected"


def publishable(branch: str | None, rules: Rules) -> bool:
    if not branch or protected_destinations(rules, {branch}):
        return False
    return is_work_branch(branch, rules) or bool((rules.delivery or {}).get("allowUnprotected"))


def protected_push(destinations: set[str], rules: Rules) -> dict | None:
    blocked = protected_destinations(rules, destinations)
    if blocked:
        return decision(rules.publication["effects"]["protectedPush"],
                        "пуш в защищённую ветку: " + ", ".join(sorted(blocked)))
    return None


def check_push(args: list[str], cwd: str | None, rules: Rules, remote: str) -> dict:
    effects = rules.publication["effects"]
    unresolved = effects["unverifiedPush"]
    explicit = explicit_destinations(args)
    if blocked := protected_push(explicit, rules):
        return blocked
    positional = [a for a in args if not a.startswith("-")]
    branch = current_branch(cwd)

    def unverified(reason: str) -> dict:
        # Unsupported options must not turn a known veto into a question.
        # Never pass them to the Git probe.
        targets = set(explicit)
        if not targets:
            configured = subprocess.run(["git", "config", "--get-all", f"remote.{remote}.push"],
                                        cwd=cwd, text=True, capture_output=True)
            for spec in configured.stdout.splitlines():
                target = spec.lstrip("+").rsplit(":", 1)[-1].removeprefix("refs/heads/")
                targets.add(target or "*")
        if branch and (not targets or "HEAD" in targets):
            targets.add(branch)
        if veto := protected_push(targets, rules):
            return veto
        try:
            check_remote_head(rules, remote, *targets, cwd=cwd)
        except (OSError, RulesError) as error:
            return decision(effects["protectedPush"], f"git push: {error}")
        return decision(unresolved, reason)

    unsupported = any(arg.startswith("-") and arg not in rules.publication["probeFlags"] for arg in args)
    if unsupported or any(spec.startswith(("+", ":")) for spec in positional[1:]):
        return unverified("git push: параметры требуют решения человека")
    ambiguous = False
    if not positional:
        for key in ([f"branch.{branch}.pushRemote", "remote.pushDefault", f"branch.{branch}.remote"]
                    if branch else ["remote.pushDefault"]):
            configured = subprocess.run(["git", "config", "--get", key], cwd=cwd, text=True, capture_output=True)
            if configured.returncode == 0:
                if configured.stdout.strip() != remote:
                    return unverified(f"git push: без вопроса проверяется только remote {remote}")
                break
        else:
            # Porcelain identifies the destination ref, not the remote name.
            # Never check a different remote's HEAD for an implicit push.
            remotes = subprocess.run(["git", "remote"], cwd=cwd, text=True, capture_output=True)
            names = remotes.stdout.splitlines()
            if remotes.returncode or remote not in names:
                return unverified(f"git push: явно укажите remote {remote}")
            ambiguous = len(names) != 1
            # With multiple remotes and no configured push remote Git uses
            # origin. Only probe if that is the policy's own remote.
            if ambiguous and remote != "origin":
                return unverified(f"git push: явно укажите remote {remote}")
    elif positional[0] != remote:
        return decision(unresolved, f"git push: без вопроса проверяется только remote {remote}")
    try:
        probe = subprocess.run(
            ["git", "push", "--dry-run", "--porcelain", "--no-verify", *positional],
            cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=8,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "true", "LC_ALL": "C"},
        )
    except (OSError, subprocess.SubprocessError):
        return unverified("git push: не удалось проверить назначение")
    destinations = {line.split("\t")[1].rsplit(":", 1)[-1]
                    for line in probe.stdout.splitlines() if line.count("\t") >= 2}
    branches = {ref.removeprefix("refs/heads/") for ref in destinations if ref.startswith("refs/heads/")}
    if blocked := protected_push(branches, rules):
        return blocked
    try:
        check_remote_head(rules, remote, *branches, cwd=cwd)
    except (OSError, RulesError) as error:
        return decision(effects["protectedPush"], f"git push: {error}")
    if probe.returncode or not destinations or any(not ref.startswith("refs/heads/") for ref in destinations):
        return unverified("git push: Git не подтвердил назначение только в рабочие ветки")
    if any(not publishable(ref.removeprefix("refs/heads/"), rules) for ref in destinations):
        return decision(effects["invalidDestination"], "git push: назначение не соответствует шаблонам branches")
    if ambiguous:
        return decision(unresolved, f"git push: явно укажите remote {remote}")
    return decision(effects["verifiedPush"], "Git подтвердил пуш только в рабочие ветки")


def project_policy(cwd: str | None) -> Rules | None:
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=cwd, text=True, capture_output=True)
    worktree = Path(top.stdout.strip()) if top.returncode == 0 else Path(cwd or ".")
    try:
        return load(worktree, fallback=False)
    except RulesNotFound:
        common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
                                cwd=cwd, text=True, capture_output=True)
        if common.returncode == 0:
            try:
                return load(Path(common.stdout.strip()).parent, fallback=False)
            except RulesNotFound:
                pass
        return None


def option(args: list[str], *names: str) -> str | None:
    for i, a in enumerate(args):
        for n in names:
            if a == n and i + 1 < len(args):
                return args[i + 1]
            if a.startswith(n + "="):
                return a.split("=", 1)[1]
    return None


def pr_branches(args: list[str]) -> tuple[str | None, str | None] | None:
    """Read gh's original argv once, consuming values even when they look like flags."""
    branches = {}
    positional = []
    tokens = iter(args)
    for token in tokens:
        if token.startswith("--"):
            flag, sep, value = token.partition("=")
            if flag in {"--draft", "--dry-run", "--editor", "--fill", "--fill-first",
                        "--fill-verbose", "--no-maintainer-edit", "--web"}:
                continue
            if flag not in {"--base", "--head", "--repo", "--assignee", "--attach", "--body",
                            "--body-file", "--label", "--milestone", "--project", "--recover",
                            "--reviewer", "--template", "--title"}:
                return None
            if not sep:
                value = next(tokens, None)
        elif token.startswith("-"):
            # Boolean shorthands can precede a value flag, e.g. -dBdevelop.
            short = token[1:].lstrip("defw")
            if not short or short in ("=true", "=false"):
                continue
            if short[0] not in "BHRabFlmprTt":
                return None
            flag = {"B": "--base", "H": "--head"}.get(short[0])
            value = short[1:].removeprefix("=") if len(short) > 1 else next(tokens, None)
        else:
            positional.append(token)
            continue
        if value is None:
            return None
        if flag in ("--base", "--head"):
            if flag in branches or not value or value.startswith("-"):
                return None
            branches[flag] = value
    if positional != ["pr", "create"]:
        return None
    return branches.get("--base"), branches.get("--head")


def github_json(args: list[str], cwd: str | None):
    out = subprocess.run(args, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True,
                         text=True, timeout=4, env={**os.environ, "GH_PROMPT_DISABLED": "1"})
    if out.returncode:
        raise ValueError("GitHub не подтвердил состояние PR")
    return json.loads(out.stdout)


def check_merge(args: list[str], cwd: str | None, opts: dict, rules: Rules) -> dict:
    rejected = rules.publication["effects"]["rejectedMerge"]
    delivery = rules.delivery or {}
    merge = delivery.get("merge")
    if not merge:
        return decision(rejected, "слияние агентом не настроено: укажите delivery.merge в branch-rules.json")
    method = "--" + merge["method"]
    sha = option(args, "--match-head-commit")
    target = [arg for arg in args if arg.isdecimal()]
    # Check only the supported single-PR form; the SHA checked on GitHub
    # must also be the one gh will bind to the actual merge.
    accepted = {method, "--match-head-commit", f"--match-head-commit={sha}", sha, *target}
    if (method not in args or not sha or not re.fullmatch(r"[a-fA-F0-9]{7,64}", sha)
            or len(target) != 1 or any(arg not in accepted for arg in args)
            or sum(arg == "--match-head-commit" or arg.startswith("--match-head-commit=") for arg in args) != 1):
        return decision(rejected, f"укажите номер PR, {method} и --match-head-commit <SHA>")
    gh = ["gh", *(["-R", opts["repo"]] if "repo" in opts else [])]
    try:
        pr = github_json([*gh, "pr", "view", target[0], "--json",
                          "baseRefName,headRefName,headRefOid,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup"], cwd)
        if pr["baseRefName"] != delivery["base"] or not is_work_branch(pr["headRefName"], rules):
            return decision(rejected, "ветки PR не соответствуют delivery.base и branches")
        if pr["isDraft"] is not rules.publication["mergeDraft"] or pr["headRefOid"] != sha:
            return decision(rejected, "PR — черновик или SHA головы изменился")
        approved = pr["reviewDecision"] == "APPROVED"
        no_review = pr["reviewDecision"] == "" and not rules.publication["requireReviewApproval"]
        if pr["mergeStateStatus"] not in rules.publication["mergeStates"] or not (approved or no_review):
            return decision(rejected, "GitHub ещё не подтвердил готовность PR к слиянию")
        checks = pr["statusCheckRollup"]
        if "workflow" in merge:
            runs = github_json([*gh, "run", "list", "--workflow", merge["workflow"], "--commit", sha,
                                "--event", "pull_request", "--json", "databaseId,headSha,conclusion", "--limit", "1"], cwd)
            if not runs or runs[0]["headSha"] != sha or runs[0]["conclusion"] != "success":
                return decision(rejected, "не прошёл запуск workflow для этого SHA и события pull_request")
            checks = github_json([*gh, "run", "view", str(runs[0]["databaseId"]), "--json", "jobs"], cwd)["jobs"]
        for name in merge["requiredChecks"]:
            matching = [check for check in checks if (check.get("name") or check.get("context")) == name]
            if not matching or any((check.get("conclusion") or check.get("state") or "").upper() != "SUCCESS"
                                   for check in matching):
                return decision(rejected, f"обязательная проверка не прошла: {name}")
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return decision(rejected, "не удалось подтвердить состояние PR через GitHub")
    return decision(rules.publication["effects"]["verifiedMerge"], "PR соответствует branch-rules.json и условиям GitHub")


def split(cmd: str) -> tuple[list[list[str]], bool]:
    """(простые команды, были ли операторы). Перевод строки — разделитель."""
    lex = shlex.shlex(cmd.replace("\n", " ; "), posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    segs: list[list[str]] = [[]]
    ops = False
    for t in lex:
        if t and set(t) <= OPERATOR:
            ops = True
            segs.append([])
        else:
            segs[-1].append(t)
    return [s for s in segs if s], ops


def normalize(seg: list[str]) -> list[str]:
    """Без присваиваний и префиксов (`env`, `command`…); программа — по имени."""
    i = 0
    while i < len(seg) and ("=" in seg[i] and not seg[i].startswith("-") or seg[i] in PREFIXES):
        i += 1
    seg = seg[i:]
    return [os.path.basename(seg[0]).lstrip("\\"), *seg[1:]] if seg else []


def parse(seg: list[str]) -> tuple[str, list[str], dict]:
    """(инструмент, [подкоманда, аргументы…], глобальные опции) для git и gh."""
    seg = normalize(seg)
    if not seg:
        return "", [], {}
    tool, rest, opts = seg[0], seg[1:], {}
    if tool == "git":
        i = 0
        while i < len(rest) and rest[i].startswith("-"):
            if rest[i] in GIT_VALUE_OPTS and i + 1 < len(rest):
                opts[rest[i]] = rest[i + 1]
                i += 2
            else:
                i += 1
        rest = rest[i:]
    elif tool == "gh":
        out, i = [], 0
        while i < len(rest):
            if rest[i] in ("-R", "--repo") and i + 1 < len(rest):
                opts["repo"] = rest[i + 1]
                i += 2
                continue
            if rest[i].startswith("--repo="):
                opts["repo"] = rest[i].split("=", 1)[1]
            else:
                out.append(rest[i])
            i += 1
        rest = out
    return tool, rest, opts


def touches_remote(seg: list[str]) -> bool:
    if seg[:3] == ["gh", "pr", "create"] and seg[3:] in (["--help"], ["-h"]):
        return False
    tool, rest, _ = parse(seg)
    if tool in WRAPPERS and "-c" in rest:
        inner = rest[rest.index("-c") + 1:rest.index("-c") + 2]
        try:
            return any(touches_remote(s) for s in split(inner[0])[0]) if inner else False
        except ValueError:
            return True
    return (tool == "git" and rest[:1] == ["push"]) or (
        tool == "gh" and rest[:1] == ["pr"] and rest[1:2] in (["create"], ["merge"]))


def is_plain_read(cmd: str) -> bool:
    """Prove common reads are not publications without probing Git or GitHub."""
    # A single-quoted search pattern is data, including regex operators.
    # Do not accept pager options, substitutions or a second shell command.
    if re.fullmatch(r"(?:git (?:-C [\w./-]+ )?grep|grep|rg) (?:-[nliEFw]+ )*"
                    r"'(?!-)[^'\r\n\0]+'(?: [\w./-]+)*", cmd):
        return True
    # Literal input to the policy checker describes a hypothetical operation.
    if re.fullmatch(r"python3 -B [\w./-]+/branch_policy\.py <<< '[^'\r\n\0]+'", cmd):
        return True
    if re.fullmatch(r"diff -u (?:--label [\w./-]+ ){2}(?:[\w./-]+ )*"
                    r"(?:\d+< )?<\(git show [\w./:-]+\)(?: [\w./-]+)*", cmd):
        return True
    # Do not rely on shlex to classify dynamic arguments, shell code or wrappers.
    if any(char in cmd for char in "$`\\#\r\n\0*?[]{}~"):
        return False
    try:
        segs, ops = split(cmd)
    except ValueError:
        return False
    if ops or len(segs) != 1:
        return False
    words = segs[0]
    return (words[:3] == ["gh", "run", "list"] or words[0] == "cat"
            or words[:2] == ["git", "show"] and len(words) == 3 and not words[2].startswith("-")
            or words[:2] == ["diff", "-u"] and all(arg == "--label" or not arg.startswith("-") for arg in words[2:])
            or (words[0] == "rg" and all(not arg.startswith("-") or re.fullmatch(r"-[nilsvwxF]+", arg)
                                        for arg in words[1:])))


def legacy_push(segs: list[list[str]], cwd: str | None, absent_cwd: str | None) -> dict | None:
    # Only replace the removed native deny. Do not activate template branch
    # patterns, delivery rules or Git's push probe for an unconfigured project.
    for seg in segs:
        tool, rest, opts = parse(seg)
        if tool == "git" and rest[:1] == ["push"] and (targets := explicit_destinations(rest[1:])):
            push_cwd = os.path.join(cwd or ".", opts["-C"]) if "-C" in opts else cwd
            rules = project_policy(push_cwd) if push_cwd != absent_cwd else None
            if blocked := protected_push(targets, rules or load()):
                return blocked
    return None


def judge(cmd: str, cwd: str | None) -> dict | None:
    try:
        segs, ops = split(cmd)
    except ValueError:
        return None
    if not segs:
        return None
    tool, rest, opts = parse(segs[0])
    if not any(touches_remote(s) for s in segs):
        return None
    policy_cwd = os.path.join(cwd or ".", opts["-C"]) if tool == "git" and rest[:1] == ["push"] and "-C" in opts else cwd
    try:
        rules = project_policy(policy_cwd)
        if rules is None:
            return legacy_push(segs, cwd, policy_cwd)
    except (OSError, RulesError, RulesNotFound) as error:
        return decision("deny", f"не удалось прочитать branch-rules.json: {error}")
    effects = rules.publication["effects"]
    base_branch = rules.delivery.get("base") if rules.delivery else None
    wrapped = tool in WRAPPERS
    single = len(segs) == 1 and not ops and not wrapped and not any(m in cmd for m in SUBST)

    # Составная команда с пушем или PR: разбирать её целиком нельзя — слова
    # соседних команд принимаются за ветки (`--base develop` у gh pr читался
    # как пуш в develop). А отдать на обычный путь прав значит повесить
    # вопрос человеку: ночью это простой до утра, так и простоял проект
    # narta. Запрет с причиной агент видит и перезапускает по отдельности.
    if not single and any(touches_remote(s) for s in segs):
        return decision(effects["compound"], "составная команда с git push / gh pr: выполни их "
                                "отдельными вызовами, без &&, ;, |, &, скобок и bash -c — "
                                "одиночные команды можно проверить отдельно")
    if not single:
        return None
    if "-C" in opts:
        cwd = os.path.join(cwd or ".", opts["-C"])
    words = [tool, *rest]
    sub = rest[:2] or [""]

    if tool == "git" and sub[0] == "push":
        git = os.path.basename(segs[0][0]) == "git"
        leading = segs[0][1:segs[0].index("push")] if "push" in segs[0] else []
        if not git or (leading and not (len(leading) == 2 and leading[0] == "-C")):
            return decision(effects["unverifiedPush"], "git push: не удалось подтвердить параметры запуска Git")
        if any(char in cmd for char in "$`\\*?[]{}~"):
            return decision(effects["unverifiedPush"], "git push: назначение зависит от оболочки")
        remote = (rules.delivery or {}).get("remote") or rules.publication["defaultRemote"]
        return check_push(words[2:], cwd, rules, remote)

    if tool == "gh" and sub == ["pr", "create"]:
        if not base_branch:
            return decision(effects["missingBase"], "маршрут PR не задан в delivery.base")
        branches = pr_branches(segs[0][1:])
        if os.path.basename(segs[0][0]) != "gh" or any(char in cmd for char in "$`\\") or branches is None:
            return decision(effects["unverifiedCreate"], "не удалось однозначно определить ветки PR")
        base, head = branches
        head = head or current_branch(cwd)
        # gh accepts --head <user>:<branch>. Protection applies to the branch.
        if head and ":" in head:
            owner, _, head = head.partition(":")
            if not owner or not head or ":" in head:
                return decision(effects["unverifiedCreate"], "не удалось определить исходную ветку PR")
        if base == base_branch and publishable(head, rules):
            return decision(effects["verifiedCreate"], f"PR из ветки фичи {head} в {base_branch}")
        return decision(effects["unverifiedCreate"], f"PR {head or '?'} → {base or 'ветка по умолчанию'}: "
                               f"без вопроса — только из ветки фичи в {base_branch} с явным --base {base_branch}")

    if tool == "gh" and sub == ["pr", "merge"]:
        if os.path.basename(segs[0][0]) != "gh" or any(char in cmd for char in "$`\\*?[]{}~"):
            return decision(effects["rejectedMerge"], "невозможно подтвердить параметры запуска gh pr merge")
        return check_merge(words[3:], cwd, opts, rules)

    return None


def main() -> None:
    data = json.load(sys.stdin)
    cmd = (data.get("tool_input") or {}).get("command") or ""
    if data.get("classify_read") is True:
        print(json.dumps({"plain_read": is_plain_read(cmd)}))
        return
    result = judge(cmd, data.get("cwd"))
    if result:
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
