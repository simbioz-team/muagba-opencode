#!/usr/bin/env python3
"""Ночной режим OpenCode: on | off | status.

Ночь — это отдельный процесс `opencode --standalone` с `MUAGBA_MODE=night`.
Поэтому `off` не может поменять окружение чужого процесса. Он ставит
пометку `<config>/opencode/muagba-night/closed/<session>.json`, и плагин
считает эту сессию дневной. Утром человек всё равно перезапускает сессию
обычным `opencode`; пометка нужна, чтобы текущий процесс сразу перестал
отказывать вместо человека.

`on` не запускает ночь сама: она печатает строку запуска лаунчером.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
from pathlib import Path


def config_dir() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "opencode" / "muagba-night"


def closed_path(session: str) -> Path:
    return config_dir() / "closed" / f"{session}.json"


def write_marker(session: str) -> Path:
    p = closed_path(session)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({
        "since": datetime.datetime.now().isoformat(timespec="seconds"),
        "session": session,
    }, ensure_ascii=False) + "\n", encoding="utf-8")
    return p


def read_marker(session: str) -> dict | None:
    p = closed_path(session)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def cmd_on(session: str, approved: str) -> int:
    if not session:
        print("night-switch: нужен --session <id>; без него нельзя понять, какую сессию перезапускать.", file=sys.stderr)
        return 2
    if approved:
        path = Path(approved)
        if not path.is_file():
            print(f"night-switch: нет файла утверждённого: {approved}", file=sys.stderr)
            return 2
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            print(f"night-switch: файл утверждённого не читается: {approved}", file=sys.stderr)
            return 2
        today = datetime.date.today().isoformat()
        if data.get("date") != today:
            print(
                f"night-switch: утверждённое не на сегодня ({data.get('date')} вместо {today}); "
                "проведи подготовку заново",
                file=sys.stderr,
            )
            return 2
    p = closed_path(session)
    if p.is_file():
        p.unlink()
    line = f"./.opencode/opencode-night --session {session}"
    if approved:
        line += f" --approved {approved}"
    print("Ночь запускается отдельным процессом:")
    print("  " + line)
    print("Закрой дневную сессию или оставь её: ночной режим действует только в новом процессе.")
    return 0


def cmd_off(session: str) -> int:
    if not session:
        print("night-switch: нужен --session <id>; без него нельзя понять, какую ночь снимать.", file=sys.stderr)
        return 2
    m = read_marker(session)
    if m is not None:
        print(f"Ночь этой сессии уже снята ({m.get('since', '?')}).")
        return 0
    write_marker(session)
    print(f"Ночь сессии {session} снята: плагин больше не отказывает вместо человека.")
    print(f"Перезапуск обычным: opencode --session {session}")
    return 0


def cmd_status(session: str) -> int:
    if not session:
        print("night-switch: нужен --session <id>.", file=sys.stderr)
        return 2
    m = read_marker(session)
    mode = os.environ.get("MUAGBA_MODE", "")
    if m is not None:
        print(f"Сессия {session}: ночь снята с {m.get('since', '?')}.")
    elif mode == "night":
        print(f"Сессия {session}: ночной режим (MUAGBA_MODE=night).")
    else:
        print(f"Сессия {session}: дневной режим.")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["on", "off", "status"])
    ap.add_argument("--session", default=os.environ.get("OPENCODE_SESSION_ID", ""))
    ap.add_argument("--approved", default="")
    a = ap.parse_args()
    if a.cmd == "on":
        return cmd_on(a.session, a.approved)
    if a.cmd == "off":
        return cmd_off(a.session)
    return cmd_status(a.session)


if __name__ == "__main__":
    sys.exit(main())
