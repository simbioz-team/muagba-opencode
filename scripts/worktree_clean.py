#!/usr/bin/env python3
"""Уборка слитых рабочих деревьев исполнителей — механикой, а не правилом.

Claude Code убирает дерево сабагента, только если тот ничего не изменил;
исполнитель коммитит всегда, и дерево остаётся всегда. Правило «слитое
убирать сразу после слияния» координаторы не держали: 02.12 у наставника
стояло 315 деревьев (246 ГБ), у narta 89 (48 ГБ), своп был забит.

Убирается дерево, только если всё сразу:
  - это дерево агента или задачи: имя подходит под `worktrees` из
    `.opencode/branch-rules.json` проекта (agent, task, legacy). Нет
    проектного файла — прежний набор `.opencode/worktrees/agent-*`;
  - не заблокировано (`git worktree lock` — Claude Code держит так живые);
  - не трогалось `MUAGBA_WORKTREE_CLEAN_AGE_H` часов (3);
  - чистое: `git status --porcelain` пуст, неотслеживаемых тоже нет;
  - слито: HEAD — предок основной ветки, либо его изменения в ней уже есть
    (слияние со склейкой: `git merge-tree` с основной веткой даёт её же
    дерево; rebase или cherry-pick: `git cherry` не находит ни одного
    коммита, которого нет в основной), либо HEAD уже в другой ветке на
    сервере (влито в ветку фичи);
  - `.env` дерева — копия: каждая его строка есть в `.env` основного
    checkout'а. Своя строка — дерево остаётся: вернуть её неоткуда.
Осиротевший каталог `agent-*` — git его уже не знает (дерево снято, а
файлы остались) — убирается, если не трогался столько же и `.env` в нём
копия. Файлы, созданные контейнером от root (`.hypothesis`, кэши), снять
не выйдет: каталог остаётся, журнал называет его и причину.
У наставника и narta 03.12 вливали rebase'ом: 29 слитых деревьев (28 ГБ)
проверка не узнала, 132 осиротевших каталога копились рядом.
    Основная ветка — `origin/HEAD`, `origin/develop`, `origin/main`,
    `origin/master`, какие есть; сеть не трогается.
Удаление — `git worktree remove` без `--force`, ветка — `git branch -d`:
git сам откажется, если там работа. Склеенная ветка остаётся (её `-d` не
снимает), коммиты не теряются.

Вызовы:
  hook            — SessionStart и PostToolUse (Bash): после слияния,
                    `land`, `gh pr merge` и на старте сессии запускает
                    уборку в фоне, не чаще раза в 10 минут на репозиторий;
  run <путь>      — убрать сейчас, вывести итог;
  run <путь> --dry-run — только показать.
Журнал — `.opencode/logs/worktree-clean.log` основного checkout'а.
`MUAGBA_WORKTREE_CLEAN=off` — no-op. Нет деревьев агентов — no-op.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import branch_rules  # noqa: E402
from runtime_paths import RuntimePaths, has_project_history, storage_path  # noqa: E402

TRIGGER = re.compile(r"\bgit\b[^|;&]*\bmerge\b|\bgh\s+pr\s+merge\b|(^|[\s/])land(\s|$)|\bworktree\s+remove\b")
EVERY_S = 600
BASES = ("origin/HEAD", "origin/develop", "origin/main", "origin/master")
# Прежнее поведение: проект не завёл branch-rules.json — узнаём только деревья
# агентов. Расширять набор без спроса нельзя: уборщик начал бы снимать то,
# чего база раньше не трогала.
LEGACY_PATTERNS = ("agent-*",)


def git(cwd, *args) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)


def main_checkout(path) -> Path | None:
    r = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if r.returncode:
        return None
    common = Path(r.stdout.strip())
    return common.parent if common.name == ".git" else None


def bases(main: Path) -> list[str]:
    out = []
    for b in BASES:
        r = git(main, "rev-parse", "--verify", "-q", b + "^{commit}")
        if r.returncode == 0 and r.stdout.strip() not in out:
            out.append(r.stdout.strip())
    return out


def merged(main: Path, head: str, base_shas: list[str], branch: str = "") -> str | None:
    for b in base_shas:
        if git(main, "merge-base", "--is-ancestor", head, b).returncode == 0:
            return "ancestor"
    for b in base_shas:
        r = git(main, "merge-tree", "--write-tree", b, head)
        if r.returncode == 0:
            tree = r.stdout.split("\n", 1)[0].strip()
            if tree and tree == git(main, "rev-parse", b + "^{tree}").stdout.strip():
                return "squash"
    for b in base_shas:
        ch = git(main, "cherry", b, head)
        lines = ch.stdout.split()
        if ch.returncode == 0 and lines and "+" not in lines:
            return "rebase"
    # Влито в ветку фичи, которая уже на сервере: работа сохранена и
    # продолжается там, а не в этом дереве. Своя ветка дерева не в счёт.
    own = {"origin/" + branch} if branch else set()
    r = git(main, "branch", "-r", "--format=%(refname:short)", "--contains", head)
    if any(x and x not in own and not x.endswith("/HEAD") for x in r.stdout.split()):
        return "feature"
    return None


def patterns_for(main: Path) -> tuple[list[str], str]:
    """Шаблоны деревьев из правил проекта; иначе прежний agent-*.

    Проектный файл есть — берём все группы (agent, task, legacy): с 0.3.0
    дерево задачи зовётся `feature-<ключ>`, и прежний набор его не узнавал.
    Файла нет — остаёмся на старом наборе. Битые правила тоже откатывают к
    нему: уборщик не разбирает схему, об этом человеку говорит проба
    `git.branch-rules`, а снимать чужие деревья из-за опечатки нельзя.
    """
    try:
        rules = branch_rules.load(main, fallback=False)
        patterns = branch_rules.worktree_patterns(rules)
        if patterns:
            return patterns, rules.source
    except (branch_rules.RulesNotFound, branch_rules.RulesError, OSError):
        pass
    return list(LEGACY_PATTERNS), "правил проекта нет — прежний agent-*"


def tree_rel(main: Path, path: str) -> str:
    """Путь дерева относительно основного checkout; вне его — пусто."""
    try:
        return Path(os.path.abspath(path)).relative_to(os.path.abspath(main)).as_posix()
    except (ValueError, OSError):
        return ""


def candidate_trees(main: Path, patterns: list[str]) -> list[dict]:
    """Деревья этого checkout'а, чьё имя подходит под шаблоны проекта."""
    r = git(main, "worktree", "list", "--porcelain")
    out = []
    for block in r.stdout.split("\n\n"):
        info = {}
        for line in block.strip().splitlines():
            k, _, v = line.partition(" ")
            info[k] = v
        p = info.get("worktree", "")
        rel = tree_rel(main, p) if p else ""
        if rel and Path(p).is_dir() and branch_rules.matches_patterns(patterns, rel):
            out.append(info)
    return out


def touched_h(tree: Path) -> float:
    m = tree.stat().st_mtime
    gd = git(tree, "rev-parse", "--absolute-git-dir")
    if gd.returncode == 0:
        for f in ("index", "HEAD"):
            p = Path(gd.stdout.strip()) / f
            if p.exists():
                m = max(m, p.stat().st_mtime)
    return (time.time() - m) / 3600


def env_copy(tree: Path, main: Path) -> bool:
    e = tree / ".env"
    if not e.is_file():
        return True
    try:
        mine = set((main / ".env").read_text(errors="ignore").splitlines())
        return all(l in mine for l in e.read_text(errors="ignore").splitlines())
    except OSError:
        return False


def drop_dir(d: Path) -> str:
    """Снять осиротевший каталог; вернуть причину, если не вышло."""
    import shutil
    errs = []
    shutil.rmtree(d, onerror=lambda f, p, e: errs.append(p))
    if not d.exists():
        return ""
    try:
        other = next((p for p in errs if Path(p).exists() and Path(p).stat().st_uid != os.getuid()), None)
    except OSError:
        other = None
    return f"файлы другого владельца ({other}) — снять от него (docker от root)" if other else "не удалось удалить"


def run(main: Path, dry: bool) -> dict:
    age = float(os.environ.get("MUAGBA_WORKTREE_CLEAN_AGE_H", "3"))
    base_shas = bases(main)
    res = {"removed": [], "skipped": {}, "failed": []}

    def skip(why):
        res["skipped"][why] = res["skipped"].get(why, 0) + 1

    if not base_shas:
        return res
    patterns, source = patterns_for(main)
    res["patterns"] = source
    known = set()
    for info in candidate_trees(main, patterns):
        known.add(os.path.realpath(info["worktree"]))
        tree = Path(info["worktree"])
        if "locked" in info:
            skip("заблокировано"); continue
        if touched_h(tree) < age:
            skip("свежее"); continue
        if not env_copy(tree, main):
            skip("свой .env"); continue
        if has_project_history(tree):
            skip("проектная история в дереве"); continue
        st = git(tree, "status", "--porcelain")
        if st.returncode or st.stdout.strip():
            skip("с правками"); continue
        branch = info.get("branch", "").removeprefix("refs/heads/")
        how = merged(main, info.get("HEAD", ""), base_shas, branch)
        if not how:
            # Свои коммиты, которых нет в основной: работа брошена или ждёт.
            # Убрать без человека нельзя — но и копиться молча не должно:
            # у narta 03.12 таких 66 (39 ГБ). Старые журнал называет.
            if touched_h(tree) > 48:
                skip("не слито, старше 2 дн"); res.setdefault("stale", []).append(tree.name)
            else:
                skip("не слито")
            continue
        if dry:
            res["removed"].append((tree.name, branch, how)); continue
        r = git(main, "worktree", "remove", str(tree))
        if r.returncode:
            res["failed"].append((tree.name, r.stderr.strip().splitlines()[-1:] or [""]))
            continue
        if branch and how == "ancestor":
            git(main, "branch", "-d", branch)
        res["removed"].append((tree.name, branch, how))
    # Осиротевшие каталоги — в обоих местах, которые знают правила: текущем
    # `.opencode/worktrees/` и старом `.claude/worktrees/*` (группа legacy).
    for wdir in (main / ".opencode" / "worktrees", main / ".claude" / "worktrees"):
        if not wdir.is_dir():
            continue
        for d in sorted(wdir.iterdir()):
            rel = tree_rel(main, d)
            if not rel or not branch_rules.matches_patterns(patterns, rel):
                continue
            if not d.is_dir() or os.path.realpath(d) in known:
                continue
            if (d / ".git").exists() and git(d, "rev-parse", "--git-dir").returncode == 0:
                continue  # git его знает (дерево другого репозитория или живое)
            try:
                if (time.time() - d.stat().st_mtime) / 3600 < age:
                    skip("свежее"); continue
            except OSError:
                continue
            if not env_copy(d, main):
                skip("свой .env"); continue
            if has_project_history(d):
                skip("проектная история в дереве"); continue
            if dry:
                res["removed"].append((d.name, "", "сирота")); continue
            why = drop_dir(d)
            if why:
                res["failed"].append((d.name, [why])); continue
            res["removed"].append((d.name, "", "сирота"))
    return res


def log(main: Path, res: dict) -> None:
    if not (res["removed"] or res["failed"] or res.get("stale")):
        return
    try:
        path = storage_path(RuntimePaths(main).shared_file("logs", "worktree-clean.log"))
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S%z')} убрано {len(res['removed'])}"
                    f" ({', '.join(n for n, _, _ in res['removed'])}); пропущено {res['skipped']};"
                    f" отказов {len(res['failed'])} {res['failed']}"
                    + (f"; не слито старше 2 дн — решить: {', '.join(res['stale'])}" if res.get("stale") else "")
                    + "\n")
    except OSError:
        pass


def cmd_run(path: str, dry: bool) -> int:
    main = main_checkout(path)
    if not main:
        print("не репозиторий git:", path, file=sys.stderr)
        return 1
    res = run(main, dry)
    if not dry:
        log(main, res)
    verb = "к уборке" if dry else "убрано"
    print(f"{main.name}: {verb} {len(res['removed'])}, пропущено {res['skipped']}, отказов {len(res['failed'])}")
    for n, b, how in res["removed"]:
        print(f"  {n} {b} ({how})")
    for n, e in res["failed"]:
        print(f"  отказ: {n} {e}")
    if res.get("stale"):
        print(f"  не слито, старше 2 дн ({len(res['stale'])}) — решить, влить или бросить: {', '.join(res['stale'])}")
    return 0


def cmd_hook() -> int:
    if os.environ.get("MUAGBA_WORKTREE_CLEAN", "").lower() in ("off", "0", "no"):
        return 0
    try:
        data = json.load(sys.stdin)
    except Exception:
        return 0
    if data.get("hook_event_name") == "PostToolUse":
        cmd = (data.get("tool_input") or {}).get("command") or ""
        if not TRIGGER.search(cmd):
            return 0
    main = main_checkout(data.get("cwd") or os.getcwd())
    if not main or not (main / ".opencode" / "worktrees").is_dir():
        return 0
    common = git(main, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.strip()
    stamp = Path(common) / "muagba-worktree-clean"
    try:
        if time.time() - stamp.stat().st_mtime < EVERY_S:
            return 0
    except OSError:
        pass
    try:
        stamp.touch()
    except OSError:
        return 0
    subprocess.Popen([sys.executable, os.path.abspath(__file__), "run", str(main)],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
    return 0


def main() -> int:
    a = sys.argv[1:]
    if a[:1] == ["hook"]:
        return cmd_hook()
    if a[:1] == ["run"] and len(a) >= 2:
        return cmd_run(a[1], "--dry-run" in a)
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
