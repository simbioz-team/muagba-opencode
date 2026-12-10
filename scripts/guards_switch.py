#!/usr/bin/env python3
"""Выключатель ограничений агентов в проекте: off | on | status.

  off     хуки-ограничители базы молчат, пока пометка на месте;
  on      пометка убрана, хуки снова работают;
  status  что сейчас.

Молчат protect-paths, guard-bash, heavy_guard, сторож файлов базы
(frame_lock) и гейт. Журналы, наблюдение и синхронизация работают: снятые
ограничения — не повод терять след.

Пометка — `<git common dir>/muagba-guards-off`: одна на репозиторий, то есть
на все его рабочие деревья, и вне истории. Вне git — `.opencode/` проекта.
Срока нет: выключено, пока человек не включит, и об этом напоминает каждая
сессия.

В OpenCode статические правила `permissions` в `opencode.jsonc` не
переписываются: пометка выключает динамические хуки базы. Это названный
предел — правила проекта остаются на месте.
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import subprocess
import sys
from pathlib import Path

MARK = "muagba-guards-off"


def git(cwd: Path, *args: str) -> str:
    try:
        r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    except OSError:
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def mark_path(cwd: Path) -> Path:
    """Пометка репозитория, которому принадлежит cwd. Вне git — в .opencode/."""
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if common:
        return Path(common) / MARK
    return cwd / ".opencode" / MARK


def is_off(cwd: Path) -> bool:
    return mark_path(cwd).is_file()


def load(p: Path) -> dict:
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def log_event(cwd: Path, decision: str) -> None:
    root = Path(git(cwd, "rev-parse", "--show-toplevel") or cwd)
    d = root / ".opencode" / "logs"
    if os.environ.get("MUAGBA_NO_LOG") or not d.is_dir():
        return
    rec = {"ts": datetime.datetime.now().isoformat(timespec="seconds"),
           "event": "guards", "decision": decision}
    try:
        with open(d / "agents.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError:
        pass


def cmd_off(cwd: Path) -> int:
    mark = mark_path(cwd)
    if mark.is_file():
        print(f"Ограничения уже сняты (с {load(mark).get('since', '?')}).")
        return 0
    mark.parent.mkdir(parents=True, exist_ok=True)
    mark.write_text(json.dumps({
        "since": datetime.datetime.now().isoformat(timespec="seconds"),
        "by": "human",
    }, ensure_ascii=False) + "\n", encoding="utf-8")
    log_event(cwd, "off")
    print("Ограничения агентов сняты: protect-paths, guard-bash, heavy_guard, frame_lock, гейт.")
    print("Вернуть: ./.opencode/guards on")
    return 0


def cmd_on(cwd: Path) -> int:
    mark = mark_path(cwd)
    if not mark.is_file():
        print("Ограничения и так действуют.")
        return 0
    mark.unlink()
    log_event(cwd, "on")
    print("Ограничения агентов действуют.")
    return 0


def cmd_status(cwd: Path) -> int:
    mark = mark_path(cwd)
    if mark.is_file():
        print(f"Ограничения сняты с {load(mark).get('since', '?')}. Вернуть: ./.opencode/guards on")
    else:
        print("Ограничения действуют.")
    return 0


def cmd_notice() -> int:
    """Совместимость со старым SessionStart-хуком. В OpenCode notice делает плагин."""
    try:
        inp = json.load(sys.stdin)
    except ValueError:
        inp = {}
    cwd = Path(inp.get("cwd") or os.getcwd())
    mark = mark_path(cwd)
    if not mark.is_file():
        return 0
    msg = (f"⚠ Ограничения агентов в этом проекте сняты с {load(mark).get('since', '?')}: "
           "защита путей, разбор команд, сторож файлов базы и гейт не действуют. "
           "Вернуть — человек: ! ./.opencode/guards on")
    print(msg)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["off", "on", "status", "notice"])
    ap.add_argument("--cwd", default=os.getcwd())
    a = ap.parse_args()
    if a.cmd == "notice":
        return cmd_notice()
    return {"off": cmd_off, "on": cmd_on, "status": cmd_status}[a.cmd](Path(a.cwd).resolve())


if __name__ == "__main__":
    sys.exit(main())
