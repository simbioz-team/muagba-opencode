#!/usr/bin/env python3
"""Утренний отчёт: что ночь отложила и что произошло.

  python3 night_report.py [корень проекта]

Читает утренние заметки `morning.md` и события `night_deferred` из
общего журнала проекта, включая старые пути. Стенограммы не читает.
"""
from __future__ import annotations

import sys
from heapq import nlargest
from pathlib import Path
from runtime_paths import journal_records, shared_history


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    print(f"# Утро: {root}")
    print()
    if mornings := shared_history(root, "morning.md"):
        for morning in mornings:
            text = morning.read_text(encoding="utf-8", errors="replace").strip()
            print(text or "morning.md пуст — ночь ничего не отложила.")
    else:
        print("morning.md нет — ночь ничего не отложила или не запускалась.")

    recent = nlargest(5000, journal_records(root), key=lambda record: str(record.get("ts", "")))
    deferred = [record for record in recent if record.get("event") == "night_deferred"]
    print()
    print(f"Отложенных действий в журнале: {len(deferred)}")
    for record in reversed(deferred[:20]):
        resources = record.get("resources") or []
        print(f"- {record.get('ts', '?')}: {record.get('action', '?')} {', '.join(map(str, resources))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
