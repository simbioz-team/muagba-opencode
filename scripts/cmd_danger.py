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

import re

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
    if not parts or parts[0].rsplit("/", 1)[-1] not in ("node", "nodejs"):
        return None
    code = None
    args = parts[1:]
    for i, a in enumerate(args):
        if a in ("-e", "--eval", "-p", "--print", "-pe", "-ep") and i + 1 < len(args):
            code = args[i + 1]
            break
        if a.startswith(("--eval=", "--print=")):
            code = a.split("=", 1)[1]
            break
        if not a.startswith("-"):
            return None  # node <скрипт> — execArgv пуст, помощники безопасны
    if code is None or not re.search(r"\b(require|import)\s*\(", code):
        return None
    if re.search(r"/bin/|process\.argv\s*=|\b(jest|vitest|mocha|ava|next|webpack|vite|tsc)\b", code):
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

    if cmd == "chmod":
        if any(a in ("-R", "--recursive") for a in args) and "777" in args:
            return ("выдача прав 777 рекурсивно", "укажи минимально необходимые права.")
        return None

    if cmd != "git":
        return None
    while args and args[0].startswith("-"):
        args = args[2:] if args[0] in ("-c", "-C", "--git-dir", "--work-tree", "--config-env") else args[1:]
    sub = args[0] if args else None

    if sub == "push":
        # --force-with-lease не затирает чужую работу: он проверяет, что
        # удалённая ветка не двигалась с последнего fetch.
        if any(a.startswith("--force-with-lease") for a in args):
            return None
        if "--force" in args or "-f" in args:
            return ("принудительный пуш",
                    "используй 'git push --force-with-lease' и только после "
                    "согласования с человеком.")
    if sub == "reset" and "--hard" in args:
        return ("жёсткий сброс дерева",
                "сохрани работу через 'git stash' или коммит. Незакоммиченные "
                "правки могут принадлежать другому агенту.")
    if sub == "clean":
        flags = "".join(a.lstrip("-") for a in args if a.startswith("-") and not a.startswith("--"))
        if ("f" in flags and "d" in flags) or "--force" in args:
            return ("удаление неотслеживаемых файлов",
                    "проверь 'git clean -n' и удаляй точечно: в дереве могут "
                    "лежать файлы окружения.")
    return None


def main() -> int:
    machine_only = "--machine" in sys.argv[1:]
    command = sys.stdin.read()
    for parts in segments(command):
        got = machine_reason(parts) or (None if machine_only else reason(parts))
        if got:
            print(got[0])
            print(got[1])
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
