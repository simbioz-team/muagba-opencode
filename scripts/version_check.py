#!/usr/bin/env python3
"""Проверка версии установленного плагина OpenCode.

Плагин ставится как пакет (`github:` / npm), а не маркетплейсом Claude Code.
Поэтому проверяем:

- версия из `package.json` загруженной копии;
- если это git-репозиторий — стоит ли на HEAD тег `v<версия>`;
- если в репозитории есть тег новее — предупреждаем.

Ничего не решает и не падает: проверка версии не должна мешать старту.
Печатает текст предупреждений, пусто — всё в порядке.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


def git(repo: Path, *args: str) -> str:
    try:
        r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True,
                           text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def vt(v: str) -> tuple:
    try:
        return tuple(int(x) for x in v.lstrip("v").split("."))
    except ValueError:
        return ()


def main() -> int:
    root = Path(os.environ.get("MUAGBA_PLUGIN_ROOT") or Path(__file__).resolve().parent.parent)
    try:
        version = json.loads((root / "package.json").read_text(encoding="utf-8")).get("version", "")
    except (OSError, ValueError):
        return 0
    if not version:
        return 0
    if git(root, "rev-parse", "--is-inside-work-tree") != "true":
        return 0

    tag = f"v{version}"
    exact = git(root, "describe", "--tags", "--exact-match", "HEAD")
    latest = git(root, "tag", "--list", "v*", "--sort=-v:refname").splitlines()
    latest = latest[0] if latest else ""
    out: list[str] = []
    if exact and exact != tag:
        out.append(f"загружена версия {version}, но HEAD стоит на теге {exact}.")
    if not exact:
        out.append(f"версия {version} собрана не из тега {tag}: это рабочее дерево на середине правки.")
    if latest and latest != tag and vt(latest) > vt(version):
        out.append(f"в репозитории уже есть {latest}; обновить: opencode plugin update muagba-opencode.")
    if out:
        print("muagba: " + " ".join(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
