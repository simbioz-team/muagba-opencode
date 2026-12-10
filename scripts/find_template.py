#!/usr/bin/env python3
"""Где лежит каркас (template/) базы.

Плагин и каркас живут в одном репозитории, но ставятся по-разному: плагин
кэшируется, каркас копируется руками. Скил не должен просить человека вспомнить
путь к клону — путь известен Claude Code, надо только его достать.

Печатает путь и выходит с 0. Не нашёл — печатает причину в stderr и выходит с 1.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MARKER = "docs/constitution.md"  # по нему отличаем каркас от чего угодно ещё


def looks_like_template(p: Path) -> bool:
    return p.is_dir() and (p / MARKER).exists() and (p / ".opencode").is_dir()


def candidates() -> list[Path]:
    out: list[Path] = []
    # 1. Плагин сам говорит, где его корень: так делает shell-хук OpenCode.
    env = os.environ.get("MUAGBA_PLUGIN_ROOT")
    if env:
        out.append(Path(env) / "template")
    # 2. Репозиторий базы, если скрипт запущен прямо из него.
    for parent in HERE.parents:
        out.append(parent / "template")
    return out


def locate() -> Path | None:
    """Каркас или None. Вынесено из main(), чтобы copy_template.py не
    разбирал чужой stdout ради пути."""
    seen = set()
    for c in candidates():
        c = c.expanduser()
        if c in seen:
            continue
        seen.add(c)
        if looks_like_template(c):
            return c
    return None


def main() -> int:
    seen = set()
    for c in candidates():
        c = c.expanduser()
        if c in seen:
            continue
        seen.add(c)
        if looks_like_template(c):
            print(c)
            return 0
    print("не найден каркас: ни в репозитории базы, ни среди маркетплейсов.\n"
          "Подключи маркетплейс базы либо укажи путь к клону вручную.",
          file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
