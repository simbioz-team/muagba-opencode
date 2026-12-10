#!/usr/bin/env python3
"""Тяжёлая команда без слота: печатает, что совпало, и как запустить верно.

    printf '%s' "$CMD" | python3 heavy_guard.py <корень проекта>

Список тяжёлых команд — `.opencode/heavy-commands` проекта: строка —
регулярное выражение Python, ищется в простой команде (argv через пробел).
Нет файла — молчим: база ставится на любой проект без подготовки.

Слот (`.opencode/heavy-slot`) был добровольным, и 03.12 14:37 исполнитель narta
запустил `pytest -n 6` всего бэкенда мимо него — задание получено до того,
как слот приехал в проект. Порог, а не стена: скрипт или цель make, внутри
которых тяжёлое, хук не видит, поэтому `check.sh` каркаса берёт слот сам.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

from shell_split import segments

# Читающие команды: `grep jest`, `cat jest.config.js` — упоминание, не прогон.
READERS = {"grep", "egrep", "rg", "cat", "echo", "printf", "sed", "awk", "head",
           "tail", "less", "ls", "find", "git", "which", "type", "man", "wc",
           "diff", "file", "stat", "tee", "gh", "jq", "curl"}
SHELLS = {"sh", "bash", "zsh", "dash"}


def patterns(root: Path) -> list[re.Pattern]:
    f = root / ".opencode" / "heavy-commands"
    out = []
    try:
        lines = f.read_text(encoding="utf-8").splitlines()
    except OSError:
        return out
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        try:
            out.append(re.compile(line))
        except re.error:
            continue
    return out


def check(command: str, pats: list[re.Pattern], depth: int = 0) -> tuple[str, str] | None:
    """Ищем только в исполняемой части. Аргумент с пробелами — текст
    (`gh pr create --body "…jest --maxWorkers=2…"`, `git commit -m`), а не
    команда: 03.12 так отклонили PR coord. Исключение — `sh -c "<команда>"`:
    её разбираем заново, иначе `docker run … sh -c "npx jest"` прошёл бы."""
    for parts in segments(command):
        while parts and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", parts[0]):
            parts = parts[1:]  # VAR=знач перед командой
        if not parts:
            continue
        names = [p.rsplit("/", 1)[-1] for p in parts]
        if "heavy-slot" in names or names[0] in READERS:
            continue
        words = []
        for i, tok in enumerate(parts):
            if not any(ch.isspace() for ch in tok):
                words.append(tok)
            elif i and parts[i - 1] == "-c" and SHELLS & set(names[:i]) and depth < 3:
                inner = check(tok, pats, depth + 1)
                if inner:
                    return inner
        line = " ".join(words)
        for p in pats:
            if p.search(line):
                return (f"тяжёлый прогон без слота («{p.pattern}» из .opencode/heavy-commands)",
                        f"запусти: ./.opencode/heavy-slot -- {' '.join(parts)[:160]} — не больше двух "
                        "прогонов на машину, у каждого предел памяти. Слот может ждать "
                        "дольше 2 минут: дай команде timeout 600000 или run_in_background.")
    return None


def main() -> int:
    if len(sys.argv) < 2:
        return 0
    pats = patterns(Path(sys.argv[1]))
    if not pats:
        return 0
    hit = check(sys.stdin.read(), pats)
    if hit:
        print(hit[0])
        print(hit[1])
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
