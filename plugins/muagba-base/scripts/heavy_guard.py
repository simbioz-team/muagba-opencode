#!/usr/bin/env python3
"""Тяжёлая команда без слота: печатает, что совпало, и как запустить верно.

    printf '%s' "$CMD" | python3 heavy_guard.py <корень проекта>

Список тяжёлых команд — `.claude/heavy-commands` проекта: строка —
регулярное выражение Python, ищется в простой команде (argv через пробел).
Нет файла — молчим: база ставится на любой проект без подготовки.

Слот (`.claude/heavy-slot`) был добровольным, и 03.12 14:37 исполнитель narta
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
           "diff", "file", "stat", "tee"}


def patterns(root: Path) -> list[re.Pattern]:
    f = root / ".claude" / "heavy-commands"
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


def main() -> int:
    if len(sys.argv) < 2:
        return 0
    pats = patterns(Path(sys.argv[1]))
    if not pats:
        return 0
    command = sys.stdin.read()
    for parts in segments(command):
        while parts and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", parts[0]):
            parts = parts[1:]  # VAR=знач перед командой
        if not parts:
            continue
        names = [p.rsplit("/", 1)[-1] for p in parts]
        if "heavy-slot" in names or names[0] in READERS:
            continue
        line = " ".join(parts)
        for p in pats:
            if p.search(line):
                print(f"тяжёлый прогон без слота («{p.pattern}» из .claude/heavy-commands)")
                print(f"запусти: ./.claude/heavy-slot -- {line[:160]} — не больше двух "
                      "прогонов на машину, у каждого предел памяти. Слот может ждать "
                      "дольше 2 минут: дай команде timeout 600000 или run_in_background.")
                return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
