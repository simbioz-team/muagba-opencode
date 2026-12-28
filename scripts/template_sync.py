#!/usr/bin/env python3
"""Файлы каркаса обновляются сами, вместе с плагином (ADR-0017).

Каркас копируется в проект один раз, и всё, что база потом в нём меняла,
до проектов не доезжало: лаунчер ночи, правила агента в AGENTS.md —
человек копировал руками. Здесь — то, что база может обновлять сама:

- **файлы-механизмы** (`sync/manifest.json` → files): в них нет ничего от
  проекта. Переписываются, если проект их не менял: текущее содержимое
  совпадает с одной из выпущенных версий (`sync/history.json`) или с тем,
  что база записала в прошлый раз (`.opencode/muagba-sync.json`);
- **управляемые блоки** (→ blocks): правила базы между метками
  `<!-- muagba:begin <id> -->` и `<!-- muagba:end <id> -->`, остальное в
  файле — проекта. Нет меток — блок дописывается в конец файла один раз.

Изменённое проектом не трогается: сообщение говорит, где лежит новая
версия. Содержание проекта (миссия, конституция, workflow, спеки) не
трогается никогда — новое туда приходит через пробы и вопросы.

Режимы:
  (по умолчанию)  SessionStart: синхронизировать каталог сессии; молчит,
                  если версия плагина та же, что в прошлый раз;
  --build         в репозитории базы: собрать sync/ из template/ и истории git;
  --check         в репозитории базы: sync/ собран из текущего template/.
"""
from __future__ import annotations

from difflib import unified_diff
import hashlib
import json
import os
import shlex
import subprocess
import sys
from uuid import uuid4
from pathlib import Path

PLUGIN = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(PLUGIN))
from frame_lock import block_bounds, is_base_repo, project_lock, project_root, put_block, update_window, window  # noqa: E402
from src.configuration.file_transaction import DIR_FLAGS, FileImage, replace, snapshot  # noqa: E402

SYNC = PLUGIN / "sync"
STATE = ".opencode/muagba-sync.json"


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def git(cwd, *args) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(cwd), *args], capture_output=True)


def load(p: Path) -> dict:
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def delivery_fingerprint():
    return sha((SYNC / "manifest.json").read_bytes() + b"\0" + (SYNC / "history.json").read_bytes())


# --------------------------------------------------------------------------
# Сборка (репозиторий базы)
# --------------------------------------------------------------------------
def build(repo: Path, write: bool) -> list[str]:
    """Собрать sync/files, sync/blocks и sync/history.json из template/.
    Возвращает список расхождений с тем, что лежит сейчас."""
    man = load(SYNC / "manifest.json")
    tpl = repo / "template"
    want: dict[Path, bytes] = {}
    history: dict[str, list[str]] = {}
    retired = {f["path"] for f in man.get("retiredFiles", [])}
    for f in [*man["files"], *man.get("retiredFiles", [])]:
        src = tpl / f["path"]
        content = src.read_bytes() if f["path"] not in retired else None
        if content is not None and f["path"] == ".opencode/push-branch":
            # Без branch-rules и плагина обёртка должна работать самостоятельно.
            from branch_rules import publication_policy
            policy = publication_policy()
            names = policy["landProtected"] + policy["additionalPushProtected"]
            lines = content.decode().splitlines(keepends=True)
            index, = (i for i, line in enumerate(lines) if line.startswith("REMOTE="))
            lines[index] = (f'REMOTE={shlex.quote(policy["defaultRemote"])}; PROTECTED=({shlex.join(names)}); '
                            f'REQUIRE_HEAD={int(policy["requireKnownRemoteHead"])}\n')
            content = want[src] = "".join(lines).encode()
        if content is not None:
            want[SYNC / "files" / f["path"]] = content
        hs = set()
        log = git(repo, "log", "--format=%H", "--", f"template/{f['path']}").stdout.decode().split()
        for c in log:
            r = git(repo, "show", f"{c}:template/{f['path']}")
            if r.returncode == 0:
                hs.add(sha(r.stdout))
        if content is not None:
            hs.add(sha(content))
        history[f["path"]] = sorted(hs)
    for b in man.get("blocks", []):
        text = (tpl / b["path"]).read_text(encoding="utf-8")
        bb = block_bounds(text, b["id"])
        if not bb:
            raise SystemExit(f"template/{b['path']}: нет блока {b['id']}")
        inner = text[bb[0]:bb[1]]
        want[SYNC / "blocks" / f"{b['id']}.md"] = inner.encode("utf-8")
        hs = {sha(inner.encode("utf-8"))}
        for c in git(repo, "log", "--format=%H", "--", f"template/{b['path']}").stdout.decode().split():
            r = git(repo, "show", f"{c}:template/{b['path']}")
            if r.returncode == 0:
                old = r.stdout.decode("utf-8", "replace")
                ob = block_bounds(old, b["id"])
                if ob:
                    hs.add(sha(old[ob[0]:ob[1]].encode("utf-8")))
        history[f"block:{b['id']}"] = sorted(hs)
    want[SYNC / "history.json"] = (json.dumps(history, ensure_ascii=False, indent=2) + "\n").encode()
    diffs = []
    for p, data in want.items():
        cur = p.read_bytes() if p.exists() else None
        if cur != data:
            diffs.append(str(p.relative_to(PLUGIN)))
            if write:
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(data)
    return diffs


# --------------------------------------------------------------------------
# Синхронизация проекта
# --------------------------------------------------------------------------
def sync(root: Path, version: str, force: bool = False) -> tuple[list[str], list[str]]:
    """(обновлено, конфликты)."""
    with project_lock(root) as fd:
        changes, conflicts = plan(root, fd, version, force)
        if changes:
            with update_window(root):
                for path, (before, after) in changes.items():
                    replace(fd, path, before, after, uuid4().hex)
        return [path for path in changes if path != STATE], conflicts


def plan(root: Path, fd: int, version: str, force: bool = False, details=None):
    """Compare the distributed files, the previous receipt and the current tree."""
    man = load(SYNC / "manifest.json")
    hist = load(SYNC / "history.json")
    receipt = snapshot(fd, STATE)
    st = json.loads(receipt.data) if receipt else {}
    delivery = delivery_fingerprint()
    if window(root, cleanup=False):
        return {}, [f"{STATE} — открыто окно правки каркаса"]
    if st.get("version") == version and st.get("delivery") == delivery and not force:
        return {}, []
    written = dict(st.get("written") or {})
    held = dict(st.get("held") or {})
    changes, conflicts = {}, []

    def describe(path, old, new, copy):
        if details is None:
            return
        if old is None:
            lines = [f"Добавляется из поставки: {copy}"]
        elif new is None:
            lines = ["Удаляется подтверждённая копия устаревшей поставки"]
        else:
            lines = list(unified_diff(old.splitlines(), new.splitlines(), lineterm="", n=0))
            lines = lines[2:] or ["Изменяется формат файла"]
        details.setdefault(path, []).extend(lines)

    def stage(path, before, after):
        if before != after:
            original = changes[path][0] if path in changes else before
            changes[path] = (original, after)

    def known(key, data):
        return sha(data) in set(hist.get(key, [])) | {written.get(key)}

    retired = {f["path"] for f in man.get("retiredFiles", [])}
    for spec in [*man["files"], *man.get("retiredFiles", [])]:
        path = spec["path"]
        copy = SYNC / "files" / path
        try:
            before = snapshot(fd, path)
            if spec.get("requires") and snapshot(fd, spec["requires"]) is None:
                continue
        except (OSError, ValueError):
            conflicts.append(f"{path} — небезопасный путь или файл")
            continue
        if path in retired:
            if before is None:
                written.pop(path, None)
            elif (path in held or sha(before.data) != written.get(path)
                  or sha(before.data) not in hist.get(path, [])
                  or before.mode != (0o755 if spec.get("exec") else 0o644)):
                conflicts.append(f"{path} — снят с поставки, но подтверждённая копия базы не найдена")
            else:
                stage(path, before, None)
                describe(path, before.data.decode("utf-8"), None, copy)
                written.pop(path, None)
            continue
        new = copy.read_bytes()
        if before is None and not spec.get("create"):
            continue
        if before is not None and before.data != new:
            if path in held:
                conflicts.append(f"{path} — закреплён за проектом; новая версия: {copy} "
                                 "(скопируйте её на место — файл вернётся базе)")
                continue
            if not known(path, before.data):
                conflicts.append(f"{path} — изменён в проекте; новая версия: {copy}")
                continue
        mode = before.mode if before else 0o644
        if spec.get("exec") and (before is None or before.data != new):
            mode |= 0o111
        stage(path, before, FileImage(new, mode))
        if before is None or before.data != new:
            describe(path, before.data.decode("utf-8") if before else None, new.decode("utf-8"), copy)
        written[path] = sha(new)
        held.pop(path, None)

    for b in man.get("blocks", []):
        path, bid = b["path"], b["id"]
        try:
            before = changes[path][1] if path in changes else snapshot(fd, path)
            if before is None:
                continue
            text = before.data.decode("utf-8")
        except (OSError, ValueError):
            conflicts.append(f"{path} — небезопасный путь или файл")
            continue
        copy = SYNC / "blocks" / f"{bid}.md"
        new = copy.read_bytes().decode("utf-8")
        key = f"block:{bid}"
        bb = block_bounds(text, bid)
        begins = text.count(f"<!-- muagba:begin {bid}")
        ends = text.count(f"<!-- muagba:end {bid} -->")
        if (begins, ends) != ((1, 1) if bb else (0, 0)):
            conflicts.append(f"{path}, блок {bid} — неполные или повторные метки")
            continue
        if bb is None:
            text = put_block(text, bid, new)
            describe(path, None, new, copy)
        else:
            inner = text[bb[0]:bb[1]].replace("\r\n", "\n")
            if inner != new and (key in held or not known(key, inner.encode())):
                reason = "закреплён за проектом" if key in held else "правлен в проекте"
                conflicts.append(f"{path}, блок {bid} — {reason}; новая версия: {copy}")
                continue
            if inner != new:
                text = put_block(text, bid, new)
                describe(path, inner, new, copy)
        stage(path, before, FileImage(text.encode(), before.mode))
        written[key] = sha(new.encode())
        held.pop(key, None)

    if changes or written or held or receipt:
        next_state = {**st, "version": version, "delivery": delivery, "written": written}
        if held:
            next_state["held"] = held
        else:
            next_state.pop("held", None)
        stage(STATE, receipt, FileImage((json.dumps(next_state, ensure_ascii=False, indent=2) + "\n").encode(),
                                        receipt.mode if receipt else 0o644))
    return changes, conflicts


def main() -> int:
    args = sys.argv[1:]
    if args and args[0] in ("--build", "--check"):
        repo = PLUGIN
        diffs = build(repo, write=args[0] == "--build")
        if args[0] == "--check" and diffs:
            print("sync/ не собран из текущего template/: " + ", ".join(diffs)
                  + ". Запусти: python3 scripts/template_sync.py --build")
            return 1
        print("sync/: " + (", ".join(diffs) if diffs else "без изменений"))
        return 0
    if args and args[0] == "--window-closed":
        return int(window(Path(args[1]), cleanup=False) is not None)
    try:
        inp = json.load(sys.stdin)
    except ValueError:
        inp = {}
    cwd = Path(inp.get("cwd") or os.getcwd())
    root = project_root(cwd)
    # Репозиторий самой базы: template/ — исходник, синхронизировать некуда.
    if is_base_repo(root) or not (root / ".opencode").is_dir():
        if args == ["--plan-json"]:
            print('{"changes":[],"conflicts":[]}')
        return 0
    version = load(PLUGIN / "package.json").get("version", "?")
    if args == ["--plan-json"]:
        fd = os.open(root, DIR_FLAGS)
        details = {}
        try:
            changes, conflicts = plan(root, fd, version, details=details)
        finally:
            os.close(fd)
        print(json.dumps({"changes": [
            {"path": path, "before": before.data.decode("utf-8") if before else None,
             "after": after.data.decode("utf-8") if after else None,
             **({"expectedMode": before.mode} if before else {}),
             **({"targetMode": after.mode} if after else {})}
            for path, (before, after) in changes.items()
        ], "conflicts": conflicts, "delivery": delivery_fingerprint(), "details": details}))
        return 0
    w = window(root)
    if w and w.get("by") == "human":
        # Окно человека не закрыто: обновлять поверх его правки нельзя, а
        # сторож, пока окно открыто, не работает.
        msg = (f"Блокировка файлов базы снята человеком с {w.get('since')} и не возвращена: "
               f"сторож не работает, обновление отложено. Вернуть: "
               f"! python3 {PLUGIN / 'scripts' / 'frame_lock.py'} lock")
        print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
            "hookEventName": "SessionStart", "additionalContext": msg}}, ensure_ascii=False))
        return 0
    updated, conflicts = sync(root, version, force="--force" in args)
    if not updated and not conflicts:
        return 0
    lines = [f"muagba-base {version} обновила файлы базы в проекте:"] + [f"- {u}" for u in updated]
    if updated:
        lines.append("Проверь разницу (git diff) и закоммить отдельным коммитом "
                     f"«muagba-base {version}: обновление файлов базы».")
    if conflicts:
        lines += ["Не обновлено — проект менял эти файлы, решает человек:"] + [f"- {c}" for c in conflicts]
    msg = "\n".join(lines)
    print(json.dumps({"systemMessage": msg, "hookSpecificOutput": {
        "hookEventName": "SessionStart", "additionalContext": msg}}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as error:
        if "--plan-json" in sys.argv or "--window-closed" in sys.argv:
            print(str(error), file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
