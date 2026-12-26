#!/usr/bin/env python3
"""Утренний отчёт: что ночь отложила и что произошло.

  python3 night_report.py [корень проекта]

Читает утренние заметки `morning.md` и события `night_deferred` из
общего журнала проекта, включая старые пути. Стенограммы не читает.
"""
from __future__ import annotations

import json
import os
import re
import stat
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from heapq import nlargest
from pathlib import Path
from runtime_paths import RuntimePaths, journal_records, shared_history


def permission_summary(root: Path) -> None:
    """Only print counters for the latest 24h, never free-form log fields."""
    since = (datetime.now(timezone.utc) - timedelta(days=1)).timestamp() * 1000
    counts: Counter[str] = Counter()
    seen = set()
    try:
        morning = RuntimePaths(root).journal("morning.md", enabled=True)
        if not morning:
            raise ValueError
        directory = morning.parent / "permission-audit"
        if not directory.exists():
            return
        if directory.resolve() != directory:
            raise ValueError
        for path in directory.iterdir():
            if not re.fullmatch(r"\d{4}-\d\d-\d\d\.jsonl", path.name):
                continue
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), encoding="utf-8") as log:
                info = os.fstat(log.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise ValueError
                for line in log:
                    row = json.loads(line)
                    if not isinstance(row, dict) or row.get("mode") != "night" or row["at"] < since:
                        continue
                    kind = row["kind"]
                    if kind == "decision" and row.get("decision") == "deny":
                        kind = "deny"
                    if kind not in ("deny", "deferred", "blocked", "error"):
                        continue
                    key = (kind, row["session"], row.get("attempt") or row["id"])
                    if key not in seen:
                        counts[kind] += 1
                        seen.add(key)
    except (OSError, ValueError, TypeError, KeyError):
        print("Журнал разрешений неполон. Проверьте /muagba-base/permission-report.")
        return
    print("\nНочной режим за 24 часа по журналу разрешений:")
    print(f"Запретов: {counts['deny']}, отложено: {counts['deferred']}, "
          f"блокировок инструментов: {counts['blocked']}, ошибок: {counts['error']}.")
    print("Подробности: /muagba-base/permission-report mode=night")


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
    permission_summary(root)
    return 0


if __name__ == "__main__":
    sys.exit(main())
