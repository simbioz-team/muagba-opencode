#!/usr/bin/env python3
"""Отпечаток рабочего дерева для гейта хода.

    gate_key.py key <каталог>                 — отпечаток: хеш дерева git
    gate_key.py head <каталог> [<n>]          — отпечатки HEAD и n-1 первых предков
    gate_key.py verified <каталог> [<ветка>…] — отпечатки общих предков HEAD с ветками
    gate_key.py changed <каталог> <было> <стало> — пути, разные в двух деревьях
    gate_key.py waiting [<предел, с>] < вход хука — живые фоновые задачи агента

Гейт хода гонял check.sh на каждом закрытии хода, а у координатора ход
кончается постоянно — отдал задачу и ждёт, прочитал файл, ответил
человеку. У narta за этап 1.4 это 131 прогон и 651 минута, зелёных 130.
Отпечаток позволяет не проверять заново то, что уже проверено зелёным.

Отпечаток — хеш дерева git из рабочих файлов: отслеживаемых с правками и
неотслеживаемых, кроме игнорируемых (`git write-tree` во временном
индексе). До 0.21.1 в нём был HEAD, и коммит без правок считался новым
деревом: у narta на спеке 022 это 22 повторных прогона, ~105 мин на
критическом пути. Содержимое то же — проверять нечего. Хеш дерева к тому
же одинаков в разных рабочих деревьях: ff-слияние приносит координатору
дерево, уже проверенное гейтом исполнителя.

Чего в отпечатке нет — база данных, окружение, файлы из .gitignore: если
check.sh зависит от них, их изменение гейт не заметит.

Побочный эффект: содержимое новых и изменённых файлов ложится в базу
объектов git как объекты без ссылок — их убирает обычный `git gc`.

Не git-репозиторий или git сломан — пустой вывод: отпечатка нет, гейт
проверяет всегда.
"""
from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time


def git(cwd: str, *args: str, env: dict | None = None) -> bytes | None:
    r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, env=env)
    return r.stdout if r.returncode == 0 else None


# Журнал агентов и выжимки сжатия пишут сами хуки базы, в том числе этот
# гейт перед проверкой. В каркасе .opencode/logs/ в .gitignore, но проект без
# этой строки иначе получал бы новый отпечаток на каждом ходе.
SKIP = ".opencode/logs"


def key(cwd: str) -> str:
    top = git(cwd, "rev-parse", "--show-toplevel")
    index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index")
    if not top or not index:
        return ""
    top_s = top.decode().strip()
    with tempfile.TemporaryDirectory() as tmp:
        tmp_index = os.path.join(tmp, "index")
        # Копия настоящего индекса: в ней сведения о файлах, и git add
        # перечитывает только изменённое. Копия — с временем изменения
        # оригинала (copy2): по нему git узнаёт файлы, правленные в ту же
        # секунду, что записан индекс, и перечитывает их. С новым временем
        # такая правка выглядела бы чистой, и отпечаток не менялся бы.
        # Индекса нет (пустой репозиторий) — начинаем с пустого.
        if os.path.exists(index.decode().strip()):
            shutil.copy2(index.decode().strip(), tmp_index)
        env = {**os.environ, "GIT_INDEX_FILE": tmp_index}
        # SKIP снимается следующей командой, а не исключением в pathspec:
        # git 2.53 на `:(exclude)` пути из .gitignore отвечает кодом 1
        # («пути игнорируются… Use -f»), и отпечаток пропадал у каждого
        # проекта с .opencode/logs в .gitignore — то есть у всех по каркасу.
        # У narta 0.22.0 гейт перестал узнавать проверенное: 32 cached за
        # день стали настоящими прогонами по ~500 с.
        if git(top_s, "add", "-A", "--", ".", env=env) is None:
            return ""
        if git(top_s, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", SKIP, env=env) is None:
            return ""
        tree = git(top_s, "write-tree", env=env)
    return tree.decode().strip() if tree else ""


def trees(cwd: str, revs: list[str]) -> list[str]:
    """Отпечатки коммитов по тем же правилам, что и key: без SKIP. Голое
    `<rev>^{tree}` с ключом несравнимо, если проект держит .opencode/logs в
    git. Первый непрочитанный коммит обрывает список."""
    out = []
    with tempfile.TemporaryDirectory() as tmp:
        env = {**os.environ, "GIT_INDEX_FILE": os.path.join(tmp, "index")}
        for rev in revs:
            if git(cwd, "read-tree", rev, env=env) is None:
                break
            if git(cwd, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", SKIP, env=env) is None:
                break
            tree = git(cwd, "write-tree", env=env)
            if not tree:
                break
            out.append(tree.decode().strip())
    return out


def head(cwd: str, n: int = 1) -> list[str]:
    """Отпечатки HEAD и его первых предков (first-parent, до n штук)."""
    revs = git(cwd, "rev-list", "--first-parent", f"--max-count={n}", "HEAD")
    return trees(cwd, revs.decode().split()) if revs else []


def verified(cwd: str, refs: list[str]) -> list[str]:
    """Отпечатки общих предков HEAD с ветками, проверенными вне гейта (CI на
    PR, полная перед слиянием). Пустая строка в refs — ветка-источник
    текущей (@{upstream}) и ветка по умолчанию origin (origin/HEAD).

    Слияние PR делает хостинг, и в список зелёных гейта такие коммиты не
    попадают. Без них база нового дерева — давний зелёный предок, а база
    после rebase или слияния develop — дерево до него: в «изменённое»
    уходит весь чужой код. У narta 06.11 сессия, писавшая только спеку,
    получила 155–286 чужих путей и замеры вёрстки по 12 минут."""
    names = [r for r in refs if r] or ["@{upstream}", "refs/remotes/origin/HEAD"]
    bases = []
    for ref in names:
        mb = git(cwd, "merge-base", "HEAD", ref)
        if mb and mb.decode().strip() not in bases:
            bases.append(mb.decode().strip())
    out = []
    for b in bases:
        out += trees(cwd, [b])
    return out


def changed(cwd: str, old: str, new: str) -> list[str]:
    out = git(cwd, "diff-tree", "-r", "--name-only", "--no-renames", "-z", old, new)
    if out is None:
        raise RuntimeError("git diff-tree")
    return [p.decode("utf-8", "surrogateescape") for p in out.split(b"\0") if p]


def waiting(hook_input: str, max_age: float = 0, now: float | None = None) -> list[str]:
    """Живые фоновые shell-задачи самого агента: остановка «жду свой
    фоновый прогон» — не сдача, агент проснётся по уведомлению и
    остановится снова.

    Claude Code (2.1.3xx) кладёт во вход Stop и SubagentStop
    `background_tasks` — фоновые задачи всей сессии (снято с живого входа
    2.1.304). Там бывают:
    - `type: subagent` — фоновые сабагенты, в том числе сам остановившийся;
    - `type: shell` — фоновые команды, в том числе оставленные сабагентом
      после его остановки.
    Фоновый сабагент — не «жду свой прогон»: координатор с живым
    исполнителем, докладывающий «готово», и есть то, ради чего гейт.
    Своя shell-задача — та, чей номер есть в своей стенограмме: результат
    запуска «running in background with ID: …». Для Stop это
    `transcript_path`, для SubagentStop — `agent_transcript_path`.

    `max_age` (с): задача, запущенная раньше, не в счёт; задача, чьё время
    запуска не прочесть, при пределе тоже — ошибка стоит лишнего прогона, а
    не пропущенной проверки. Тестовый прогон
    короче отсечки гейта, а dev-сервер или сторож живут бесконечно, и
    исполнитель с таким в фоне иначе сдавался бы без гейта на каждой
    остановке. Время запуска — первая запись стенограммы с номером задачи.
    """
    try:
        d = json.loads(hook_input)
    except ValueError:
        return []
    ev = d.get("hook_event_name")
    path = {"Stop": d.get("transcript_path"), "SubagentStop": d.get("agent_transcript_path")}.get(ev)
    if not path:
        return []
    tasks = [str(t["id"]) for t in d.get("background_tasks") or []
             if isinstance(t, dict) and t.get("status") == "running" and t.get("id")
             and t.get("type", "shell") == "shell" and str(t["id"]) != d.get("agent_id")]
    if not tasks:
        return []
    started: dict[str, float | None] = {}
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                for tid in tasks:
                    if tid in started or not re.search(r"(?<![\w-])" + re.escape(tid) + r"(?![\w-])", line):
                        continue
                    try:
                        ts = json.loads(line).get("timestamp")
                        started[tid] = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
                    except (ValueError, AttributeError, TypeError):
                        started[tid] = None
    except OSError:
        return []
    now = time.time() if now is None else now
    return [t for t in tasks if t in started
            and not (max_age > 0 and (started[t] is None or now - started[t] > max_age))]


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 2 and a[0] == "key":
        print(key(a[1]))
    elif a[:1] == ["head"] and len(a) in (2, 3):
        print("\n".join(head(a[1], int(a[2]) if len(a) == 3 else 1)))
    elif a[:1] == ["verified"] and len(a) >= 2:
        print("\n".join(verified(a[1], a[2:])))
    elif len(a) == 4 and a[0] == "changed":
        try:
            sys.stdout.write("".join(p + "\n" for p in changed(a[1], a[2], a[3])))
        except RuntimeError:
            sys.exit(1)
    elif a[:1] == ["waiting"] and len(a) <= 2:
        print(" ".join(waiting(sys.stdin.read(), float(a[1]) if len(a) == 2 else 0)))
    else:
        sys.exit(2)
