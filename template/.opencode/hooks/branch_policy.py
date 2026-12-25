#!/usr/bin/env python3
"""PreToolUse (Bash): пуш, PR и слияние без вопроса — только для веток фич.

Схема веток берётся из `.opencode/branch-rules.json` проекта. MUAGBA
использует этот файл как базовую проверку пуша; проектный хук может
проверять дополнительные условия публикации.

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
Без проектного файла проверка ничего не меняет.
"""
from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

# Подстановка выполняется и внутри двойных кавычек — лексер её не видит.
SUBST = ("`", "$(")
OPERATOR = set("();<>|&")
WRAPPERS = {"bash", "sh", "zsh", "dash"}
PREFIXES = {"env", "command", "exec", "nohup", "time"}
GIT_VALUE_OPTS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix"}
PUSH_FLAGS = {"-u", "--set-upstream", "--atomic", "--porcelain", "--dry-run", "-n", "-q", "--quiet",
              "-v", "--verbose", "--progress"}


def decision(kind: str, reason: str) -> dict:
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                   "permissionDecision": kind, "permissionDecisionReason": reason}}


def current_branch(cwd: str | None) -> str | None:
    out = subprocess.run(["git", "branch", "--show-current"], cwd=cwd, capture_output=True, text=True)
    return out.stdout.strip() or None


def is_feature(branch: str | None, protected: set[str]) -> bool:
    return bool(branch) and branch not in protected and not branch.startswith("-")


def check_push(args: list[str], cwd: str | None, protected: set[str], remote: str) -> dict:
    positional = [a for a in args if not a.startswith("-")]
    explicit = {spec.lstrip("+").rsplit(":", 1)[-1].removeprefix("refs/heads/")
                for spec in positional[1:]}
    if explicit & protected:
        return decision("deny", "пуш в защищённую ветку: " + ", ".join(sorted(explicit & protected)))
    if any(arg.startswith("-") and arg not in PUSH_FLAGS for arg in args) or any(
        spec.startswith(("+", ":")) for spec in positional[1:]
    ):
        return decision("ask", "git push: параметры требуют решения человека")
    branch = current_branch(cwd)
    if not positional:
        for key in ([f"branch.{branch}.pushRemote", "remote.pushDefault", f"branch.{branch}.remote"]
                    if branch else ["remote.pushDefault"]):
            configured = subprocess.run(["git", "config", "--get", key], cwd=cwd, text=True, capture_output=True)
            if configured.returncode == 0:
                if configured.stdout.strip() != remote:
                    return decision("ask", f"git push: без вопроса проверяется только remote {remote}")
                break
    elif positional[0] != remote:
        return decision("ask", f"git push: без вопроса проверяется только remote {remote}")
    try:
        probe = subprocess.run(
            ["git", "push", "--dry-run", "--porcelain", "--no-verify", *positional],
            cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=8,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "true", "LC_ALL": "C"},
        )
    except (OSError, subprocess.SubprocessError):
        return decision("ask", "git push: не удалось проверить назначение")
    destinations = {line.split("\t")[1].rsplit(":", 1)[-1]
                    for line in probe.stdout.splitlines() if line.count("\t") >= 2}
    blocked = {ref.removeprefix("refs/heads/") for ref in destinations if ref.startswith("refs/heads/")} & protected
    if blocked:
        return decision("deny", "пуш в защищённую ветку: " + ", ".join(sorted(blocked)))
    if probe.returncode or not destinations or any(not ref.startswith("refs/heads/") for ref in destinations):
        return decision("ask", "git push: Git не подтвердил назначение только в рабочие ветки")
    return decision("allow", "Git подтвердил пуш только в рабочие ветки")


def project_policy(cwd: str | None):
    root = Path(os.environ.get("MUAGBA_PLUGIN_ROOT") or Path(__file__).resolve().parents[3])
    sys.path.insert(0, str(root / "scripts"))
    from branch_rules import RulesNotFound, load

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


def touches_remote(seg: list[str], push_only: bool = False) -> bool:
    tool, rest, _ = parse(seg)
    if tool in WRAPPERS and "-c" in rest:
        inner = rest[rest.index("-c") + 1:rest.index("-c") + 2]
        try:
            return any(touches_remote(s, push_only) for s in split(inner[0])[0]) if inner else False
        except ValueError:
            return True
    return (tool == "git" and rest[:1] == ["push"]) or (not push_only and
        tool == "gh" and rest[:1] == ["pr"] and rest[1:2] in (["create"], ["merge"]))


def judge(cmd: str, cwd: str | None, push_only: bool = False) -> dict | None:
    try:
        segs, ops = split(cmd)
    except ValueError:
        return None
    if not segs:
        return None
    tool, rest, opts = parse(segs[0])
    if push_only and not any(touches_remote(s, push_only=True) for s in segs):
        return None
    if not any(touches_remote(s) for s in segs):
        return None
    policy_cwd = os.path.join(cwd or ".", opts["-C"]) if "-C" in opts else cwd
    try:
        rules = project_policy(policy_cwd)
    except Exception as error:
        return decision("deny", f"не удалось прочитать branch-rules.json: {error}")
    if rules is None:
        return None
    protected = set(rules.protected)
    base_branch = rules.delivery.get("base") if rules.delivery else None
    wrapped = tool in WRAPPERS
    single = len(segs) == 1 and not ops and not wrapped and not any(m in cmd for m in SUBST)

    # Составная команда с пушем или PR: разбирать её целиком нельзя — слова
    # соседних команд принимаются за ветки (`--base develop` у gh pr читался
    # как пуш в develop). А отдать на обычный путь прав значит повесить
    # вопрос человеку: ночью это простой до утра, так и простоял проект
    # narta. Запрет с причиной агент видит и перезапускает по отдельности.
    if not single and any(touches_remote(s) for s in segs):
        return decision("deny", "составная команда с git push / gh pr: выполни их "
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
            return decision("ask", "git push: не удалось подтвердить параметры запуска Git")
        if any(char in cmd for char in "$`\\*?[]{}~"):
            return decision("ask", "git push: назначение зависит от оболочки")
        remote = (rules.delivery or {}).get("remote") or "origin"
        return check_push(words[2:], cwd, protected, remote)

    if not base_branch:
        return decision("ask", "маршрут PR не задан в delivery.base")

    if tool == "gh" and sub == ["pr", "create"]:
        base = option(words, "--base", "-B")
        head = option(words, "--head", "-H") or current_branch(cwd)
        if base == base_branch and is_feature(head, protected):
            return decision("allow", f"PR из ветки фичи {head} в {base_branch}")
        return decision("ask", f"PR {head or '?'} → {base or 'ветка по умолчанию'}: "
                               f"без вопроса — только из ветки фичи в {base_branch} с явным --base {base_branch}")

    if tool == "gh" and sub == ["pr", "merge"]:
        if "--admin" in words:
            return decision("ask", "gh pr merge --admin — решает человек")
        target = next((w for w in words[3:] if not w.startswith("-")), None)
        view = ["gh", *(["-R", opts["repo"]] if "repo" in opts else []), "pr", "view",
                *([target] if target else []), "--json", "baseRefName,headRefName"]
        out = subprocess.run(view, cwd=cwd, capture_output=True, text=True)
        try:
            pr = json.loads(out.stdout)
        except json.JSONDecodeError:
            return decision("ask", "не удалось узнать ветки PR — решает человек")
        base, head = pr.get("baseRefName"), pr.get("headRefName")
        if base == base_branch and is_feature(head, protected):
            return decision("allow", f"слияние PR {head} → {base_branch}")
        return decision("ask", f"слияние PR {head} → {base}: без вопроса — только из ветки фичи в {base_branch}")

    return None


def main() -> None:
    data = json.load(sys.stdin)
    cmd = (data.get("tool_input") or {}).get("command") or ""
    result = judge(cmd, data.get("cwd"), data.get("protected_push_only", False))
    if result:
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
