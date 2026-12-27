#!/usr/bin/env python3
"""Разрушительная команда в строке: печатает причину, если есть.

Раньше это были шаблоны подстроки по всей команде. Они срабатывали на
УПОМИНАНИИ: `echo "не делай git reset --hard"` блокировался наравне с самим
сбросом, а совет в сообщении об ошибке нельзя было даже процитировать.

Здесь команда разбирается на простые и смотрится argv: имя команды и её
аргументы, а не текст целиком.
"""

from __future__ import annotations

import sys

from bash_policy import POLICY, matches
from shell_split import segments  # общий разбор: см. shell_split.py


def machine_reason(parts: list[str]) -> tuple[str, str] | None:
    """Команда, роняющая машину, а не чужую работу: действует и при снятых
    ограничениях агентов — их снимают ради свободы правок, не ради OOM.

    `node -e "...; require('…/bin/jest.js')"` — форк-бомба. Инструменты с
    процессами-помощниками (jest-worker, vitest, сборщики) запускают их с
    process.execArgv родителя, а у `node -e` это `-e <тот же код>`: каждый
    помощник снова запускает весь инструмент. 02–03.12 так пять раз упала
    машина наставника — до 1271 процесса node за час, без единой строки
    вывода; с --maxWorkers=2 бомба лишь медленнее.
    """
    cfg = POLICY["machine"]
    if not parts or parts[0].rsplit("/", 1)[-1] not in cfg["executables"]:
        return None
    code = None
    args = parts[1:]
    for i, a in enumerate(args):
        if a in cfg["options"] and i + 1 < len(args):
            code = args[i + 1]
            break
        prefix = next((p for p in cfg["prefixes"] if a.startswith(p)), None)
        if prefix:
            code = a[len(prefix):]
            break
        if not a.startswith("-"):
            return None  # node <скрипт> — execArgv пуст, помощники безопасны
    if code is not None and matches(cfg["patterns"], code):
        return ("запуск инструмента через node -e",
                "его процессы-помощники наследуют `-e <код>` и запускают инструмент "
                "снова — форк-бомба, машина падает по памяти. Запусти напрямую: "
                "`cd <каталог> && npx jest <тесты>` или `node <путь>/bin/jest.js <тесты>`.")
    return None


def reason(parts: list[str]) -> tuple[str, str] | None:
    if not parts:
        return None
    cmd = parts[0].rsplit("/", 1)[-1]
    args = parts[1:]

    if cmd == "git":
        while args and args[0].startswith("-"):
            args = args[2:] if args[0] in ("-c", "-C", "--git-dir", "--work-tree", "--config-env") else args[1:]
    argv = [cmd, *args]
    flags = "".join(a[1:] for a in args if a.startswith("-") and not a.startswith("--"))
    for rule in POLICY["commands"]:
        if argv[:len(rule["argv"])] != rule["argv"]:
            continue
        if any(a.startswith(tuple(rule.get("unlessPrefix", ()))) for a in args):
            continue
        short = rule.get("orShortFlags")
        if all(set(group).intersection(args) for group in rule["all"]) or (short and set(short) <= set(flags)):
            return rule["message"][0], rule["message"][1]
    return None


def main() -> int:
    machine_only = "--machine" in sys.argv[1:]
    commands_only = "--commands" in sys.argv[1:]
    command = sys.stdin.read()
    for parts in segments(command):
        got = (None if commands_only else machine_reason(parts)) or (None if machine_only else reason(parts))
        if got:
            print(got[0])
            print(got[1])
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
