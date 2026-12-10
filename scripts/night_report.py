#!/usr/bin/env python3
"""Утренний отчёт: что ночь отложила и что произошло.

  python3 night_report.py [корень проекта]

Читает `.opencode/logs/morning.md` (что отложено человеку) и
`.opencode/logs/agents.jsonl` (события `night_deferred`). Стенограммы Claude
не читает: в OpenCode их нет.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    logs = root / ".opencode" / "logs"
    morning = logs / "morning.md"
    journal = logs / "agents.jsonl"

    print(f"# Утро: {root}")
    print()
    if morning.is_file():
        text = morning.read_text(encoding="utf-8", errors="replace").strip()
        if text:
            print(text)
        else:
            print("morning.md пуст — ночь ничего не отложила.")
    else:
        print("morning.md нет — ночь ничего не отложила или не запускалась.")

    deferred = []
    if journal.is_file():
        try:
            for line in journal.read_text(encoding="utf-8", errors="replace").splitlines()[-5000:]:
                if not line.strip():
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if record.get("event") == "night_deferred":
                    deferred.append(record)
        except OSError:
            pass
    print()
    print(f"Отложенных действий в журнале: {len(deferred)}")
    for record in deferred[-20:]:
        resources = record.get("resources") or []
        print(f"- {record.get('ts', '?')}: {record.get('action', '?')} {', '.join(map(str, resources))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
