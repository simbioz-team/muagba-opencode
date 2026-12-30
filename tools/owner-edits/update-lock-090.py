"""Обновление двух полей версии владельцем в дереве release/v0.9.0."""
import argparse
import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
VERSION = "0.9.0"


def versions():
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    return lock["version"], lock["packages"][""]["version"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", action="store_true", help="только показать изменения")
    args = parser.parse_args()
    branch = subprocess.check_output(
        ["git", "branch", "--show-current"], cwd=ROOT, text=True
    ).strip()
    if branch != f"release/v{VERSION}":
        sys.exit(f"Остановлено: текущая ветка {branch!r}, нужна release/v{VERSION}")
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    if package["name"] != "muagba-opencode" or package["version"] != VERSION:
        sys.exit("Остановлено: проверьте имя пакета и версию в package.json")
    if versions() == (VERSION, VERSION):
        print(f"package-lock.json уже обновлён до {VERSION}")
        return
    plan = f"tools/owner-edits/v{VERSION}.json"
    if json.loads((ROOT / plan).read_text(encoding="utf-8"))["path"] != "package-lock.json":
        sys.exit("Остановлено: неверный файл в плане обновления")
    cmd = [sys.executable, "tools/owner_edit.py", plan]
    if not args.preview:
        cmd.append("--apply")
    subprocess.run(cmd, cwd=ROOT, check=True)
    if not args.preview:
        if versions() != (VERSION, VERSION):
            sys.exit("Проверка двух полей версии не прошла")
        print(f"Готово: package-lock.json обновлён до {VERSION}")


if __name__ == "__main__":
    main()
