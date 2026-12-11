#!/usr/bin/env python3
"""main — выпущенное состояние: HEAD стоит ровно на теге v<version>.

Правило простое и проверяемое машиной: ветка main указывает на коммит, у
которого есть тег `v<версия из package.json>`. Версия без тега значит, что
выпуск не закончен, а тег не на HEAD — что между выпуском и main остались
коммиты, которые никто не выпускал. И то, и другое ломает установку
`#main`: проект получит невыпущенный код.

Usage:
    python3 scripts/release_check.py            # корень — родитель scripts/
    python3 scripts/release_check.py --root DIR # явный корень репозитория

Выход: 0 — main выпущен; 1 — нет, с названной причиной.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
import sys

OK = 0
FAIL = 1


def git(root: pathlib.Path, *args: str) -> tuple[int, str]:
    """Код и вывод git без исключений: причина отказа нужна текстом."""
    try:
        done = subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
        )
    except OSError as e:  # git не установлен
        return 127, str(e)
    return done.returncode, done.stdout.strip() or done.stderr.strip()


def version_of(root: pathlib.Path) -> tuple[str | None, str]:
    manifest = root / "package.json"
    if not manifest.is_file():
        return None, f"нет {manifest}"
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return None, f"{manifest} не читается: {e}"
    version = data.get("version")
    if not isinstance(version, str) or not version:
        return None, f"в {manifest} нет строки version"
    return version, ""


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        default=str(pathlib.Path(__file__).resolve().parent.parent),
        help="корень репозитория (по умолчанию — родитель каталога scripts/)",
    )
    args = parser.parse_args(argv)
    root = pathlib.Path(args.root).resolve()

    version, why = version_of(root)
    if version is None:
        print(f"✗ версия не найдена: {why}", file=sys.stderr)
        print("    Что делать: подними version в package.json.", file=sys.stderr)
        return FAIL

    tag = f"v{version}"

    code, head = git(root, "rev-parse", "HEAD")
    if code != 0:
        print(f"✗ HEAD не читается: {head}", file=sys.stderr)
        return FAIL

    # ^{commit} снимает аннотированный тег: v0.3.0 в muagba-opencode — объект
    # тега, и его собственный хеш не равен коммиту.
    code, tagged = git(root, "rev-parse", "-q", "--verify", f"refs/tags/{tag}^{{commit}}")
    if code != 0:
        print(f"✗ тега {tag} нет, а package.json говорит {version}", file=sys.stderr)
        print(
            f"    Что делать: выпустить {version} — тег {tag} на коммит HEAD "
            "и gh release create.",
            file=sys.stderr,
        )
        return FAIL

    if tagged != head:
        code, described = git(root, "describe", "--tags", "--always", "HEAD")
        near = described if code == 0 else head[:12]
        print(
            f"✗ HEAD ({head[:12]}) не на теге {tag} ({tagged[:12]}): "
            f"описан как {near}",
            file=sys.stderr,
        )
        print(
            "    Что делать: либо поднять version и выпустить новый тег на HEAD, "
            "либо убрать невыпущенные коммиты из main. Install по #main "
            "получит именно этот коммит.",
            file=sys.stderr,
        )
        return FAIL

    print(f"✓ main выпущен: {version} = {tag} ({head[:12]})")
    return OK


if __name__ == "__main__":
    sys.exit(main())
