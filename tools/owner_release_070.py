"""MUAGBA v0.7.0: без аргументов обновить только версии корневого пакета в lock."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
REPO = "simbioz-team/muagba-opencode"
VERSION = "0.7.0"
TAG = f"v{VERSION}"
BRANCH = f"release/{TAG}"


def run(*args: str) -> str:
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def require(ok: bool, message: str) -> None:
    if not ok:
        raise SystemExit(message)


def updated_lock(raw: bytes) -> bytes:
    original = json.loads(raw)
    entries = [original, original["packages"][""]]
    require(all(item["name"] == "muagba-opencode" for item in entries), "Чужой пакет")
    if all(item["version"] == VERSION for item in entries):
        return raw
    require(all(item["version"] == "0.6.0" for item in entries), "Неожиданная версия lock")
    for item in entries:
        item["version"] = VERSION
    result = raw.replace(b'"version": "0.6.0"', f'"version": "{VERSION}"'.encode(), 2)
    require(json.loads(result) == original, "Неожиданный формат: зависимости менять нельзя")
    return result


def lock(check: bool) -> None:
    path = ROOT / "package-lock.json"
    require(path.is_file() and not path.is_symlink(), "Нужен обычный package-lock.json")
    raw = path.read_bytes()
    result = updated_lock(raw)
    if raw == result:
        print(f"Обе версии уже {VERSION}.")
        return
    require(not check, "Нужно обновить две версии в package-lock.json")
    require(not run("git", "status", "--porcelain", "--", path.name), "Есть свои правки lock")
    with tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as tmp:
        tmp.write(result)
        tmp.flush()
        os.fchmod(tmp.fileno(), path.stat().st_mode & 0o777)
        os.fsync(tmp.fileno())
    require(path.read_bytes() == raw, "Файл изменился параллельно, запись отменена")
    os.replace(tmp.name, path)
    print(run("git", "diff", "--", path.name))
    print("Обновлены только две версии. Коммит и публикация не выполнялись.")


def publish(number: int, sha: str) -> None:
    require(run("git", "rev-parse", "HEAD") == sha, "Укажите полный проверенный SHA ветки выпуска")
    require(not run("git", "status", "--porcelain"), "Есть незакоммиченные правки")
    pr = ["gh", "pr", "view", str(number), "--repo", REPO, "--json"]
    info = json.loads(run(*pr, "baseRefName,headRefName,headRefOid,isCrossRepository,state,isDraft,mergeStateStatus,statusCheckRollup"))
    require(info["baseRefName"] == "main" and info["headRefName"] == BRANCH
            and not info["isCrossRepository"] and info["headRefOid"] == sha, "Не тот PR или SHA")
    require(not run("git", "ls-remote", "origin", f"refs/tags/{TAG}"), "Тег уже есть. Сверьте его вручную.")
    require(info["state"] in {"OPEN", "MERGED"}, "PR закрыт без слияния")
    passed = {c.get("name") for c in info["statusCheckRollup"] if c.get("conclusion") == "SUCCESS"}
    require({"bumped", "check"} <= passed, "Нет успешных check и bumped")
    run("gh", "pr", "checks", str(number), "--repo", REPO)
    if info["state"] == "OPEN":
        require(not info["isDraft"] and info["mergeStateStatus"] == "CLEAN", "PR не готов к слиянию")
        run("git", "fetch", "origin", "main")
        run("git", "merge-base", "--is-ancestor", "origin/main", sha)
    require(input(f"Подтвердите ревью и выпуск PR #{number} ({sha}): введите {TAG}: ") == TAG, "Отмена")
    if info["state"] == "OPEN":
        run("gh", "pr", "merge", str(number), "--repo", REPO, "--merge", "--match-head-commit", sha)
    merged = json.loads(run(*pr, "state,mergeCommit"))
    require(merged["state"] == "MERGED", "PR не влит")
    commit = merged["mergeCommit"]["oid"]
    run("git", "fetch", "origin", "main")
    require(run("git", "rev-parse", "origin/main") == commit, "main изменился")
    require(run("git", "rev-parse", f"{commit}^{{tree}}") == run("git", "rev-parse", f"{sha}^{{tree}}"),
            "Дерево main отличается от проверенного")
    notes = (ROOT / "CHANGELOG.md").read_text().split(f"## [{VERSION}]")[1].split("\n## ")[0]
    notes = notes.split("\n", 1)[1].strip()
    require(bool(notes), "Пустое описание выпуска")
    run("git", "tag", "-a", TAG, commit, "-m", f"MUAGBA {TAG}")
    run("git", "push", "origin", f"refs/tags/{TAG}")
    print(run("gh", "release", "create", TAG, "--repo", REPO, "--verify-tag",
              "--title", f"MUAGBA {TAG}", "--notes", notes))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="проверить версии без записи")
    mode.add_argument("--publish", nargs=2, metavar=("PR", "SHA"), help="влить проверенный PR и выпустить тег")
    args = parser.parse_args()
    require(run("git", "branch", "--show-current") == BRANCH, f"Нужна ветка {BRANCH}")
    for flags in [[], ["--push"]]:
        require(run("git", "remote", "get-url", *flags, "--all", "origin") == f"https://github.com/{REPO}.git", "Проверьте origin")
    require(json.loads((ROOT / "package.json").read_text())["version"] == VERSION, "Неверная версия пакета")
    lock(args.check or bool(args.publish))
    if args.publish:
        publish(int(args.publish[0]), args.publish[1])


if __name__ == "__main__":
    main()
