#!/usr/bin/env python3
"""Опасен ли `rm` в команде: печатает цель, если да, иначе молчит.

`rm -rf /tmp/build` — обычная команда. Ловить её шаблоном «rm -rf /» значит
блокировать любой абсолютный путь и врать в объяснении. Опасно другое:
корень, домашний каталог и каталоги первого уровня (`/usr`, `/etc`), где
рекурсивное удаление сносит систему целиком, а не результат сборки.

Разбор через shlex: кавычки и экранирование учитываются, `rm -rf "/"` не
проедет мимо.
"""

from __future__ import annotations

import os
import sys

from bash_policy import POLICY
from shell_split import segments  # общий разбор: см. shell_split.py

CFG = POLICY["recursive"]


def recursive_flag(arg: str) -> bool:
    if arg.startswith("--"):
        return arg in CFG["long"]
    return arg.startswith("-") and bool(set(CFG["short"]).intersection(arg[1:]))


def fatal_target(parts: list[str]) -> str | None:
    if not parts:
        return None
    name = os.path.basename(parts[0])
    if name not in CFG["executables"]:
        return None

    recursive = False
    targets: list[str] = []
    only_operands = False
    for arg in parts[1:]:
        if only_operands:
            targets.append(arg)
        elif arg == "--":
            only_operands = True
        elif arg.startswith("-") and len(arg) > 1:
            recursive |= recursive_flag(arg)
        else:
            targets.append(arg)

    if not recursive:
        return None  # без -r рекурсивного сноса не будет

    for t in targets:
        clean = t.rstrip("/") + "/" if t.endswith("/") and t != "/" else t
        if t in CFG["exact"] or clean in CFG["exact"]:
            return t
        expanded = os.path.expandvars(t)
        if expanded in CFG["exact"]:
            return t
        # Каталог первого уровня: /usr, /etc, /home — но не /home/user/build
        if t.startswith("/"):
            depth = [p for p in t.strip("/").split("/") if p not in ("", ".")]
            if len(depth) <= CFG["maxDepth"]:
                return t
        # ~/ без вложенности: ~/ или ~/*
        if t in CFG["literal"]:
            return t
    return None


def main() -> int:
    command = sys.stdin.read()
    for parts in segments(command):
        t = fatal_target(parts)
        if t:
            print(t)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
