#!/usr/bin/env python3
"""Докладывает в рабочее дерево файлы из `.worktreeinclude` проекта.

Claude Code копирует их только в деревья, которые заводит сам. Дерево,
заведённое `git worktree add` — конвейером, координатором, человеком, —
стартует без `.env`, и всё, что от него зависит, падает. У narta (17.11) так
гейт Stop краснел ~12 ходов подряд: e2e-сервер без DATABASE_URL. Скопировать
файл агент не мог — `.env` защищён, и правильно: правит его человек. Но копия
байт в байт из основного checkout'а — не правка, а то, что проект уже
объявил в `.worktreeinclude`. Её делает база, без агента и без разрешений.

Правила копии — те же, что у Claude Code: файл подходит под шаблон
`.worktreeinclude` основного checkout'а **и** игнорируется git'ом
(отслеживаемое в дереве и так есть). Сверх того:

- кладётся только недостающее: свой файл дерева не трогается никогда;
- содержимое не печатается — только пути;
- без `.worktreeinclude` в активном связанном дереве готовится только `.env`.

Подготовка дерева. Копией не поставить зависимости: `node_modules` у веток
с разными lock-файлами общим быть не может, а без них быстрая часть
`check.sh` краснеет на `tsc` (наставник, 26.11: «npm ci» вписывали руками в
каждое задание). Стек знает только проект, поэтому шаг — его:
исполняемый `.opencode/worktree-setup` в самом дереве. Нет файла — no-op.
База запускает его в корне дерева с `MUAGBA_MAIN_CHECKOUT` и
`MUAGBA_WORKTREE`, не дольше `MUAGBA_WORKTREE_SETUP_TIMEOUT` (600) с.
Скрипт обязан быть идемпотентным: гейт зовёт его перед каждым прогоном.

Режимы:
  hook          PostToolUse(Bash): после `git worktree add` подготавливает
                указанное свежее дерево и сообщает агенту, что сделано.
  fill КАТАЛОГ  наполнить одно дерево (гейт перед проверкой). Печатает пути.
  env КАТАЛОГ КООРДИНАТОР  подготовить только .env в дереве того же репозитория.
  setup КАТАЛОГ запустить `.opencode/worktree-setup` дерева. Код скрипта;
                при сбое — хвост вывода в stdout. Нет скрипта — 0.
  covers ПУТЬ   код 0, если ПУТЬ лежит в связанном дереве и база кладёт его
                сама (guard-bash: подсказка вместо «иди к человеку»).
"""

from __future__ import annotations

import errno
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def git(cwd: Path, *args: str) -> str | None:
    try:
        r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True,
                           text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 else None


def roots(path: Path) -> tuple[Path, Path] | None:
    """(корень дерева, корень основного checkout'а) для связанного дерева."""
    top = git(path, "rev-parse", "--show-toplevel")
    common = git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not top or not common:
        return None
    tree, common_dir = Path(top.removesuffix("\n")), Path(common.removesuffix("\n"))
    if common_dir.name != ".git":  # голый репозиторий — основного дерева нет
        return None
    main = common_dir.parent
    if tree.resolve() == main.resolve():
        return None
    return tree, main


def included(main: Path, *paths: str) -> list[str]:
    """Пути (от корня), которые проект просит класть в каждое дерево."""
    spec = main / ".worktreeinclude"
    if spec.is_symlink() or not spec.is_file():
        return []
    # -o -i с --exclude-from: неотслеживаемые файлы, подходящие под шаблоны
    # .worktreeinclude. Из них — только игнорируемые git'ом, как у Claude Code.
    out = git(main, "ls-files", "-z", "--others", "--ignored",
              f"--exclude-from={spec}", "--", *paths)
    if not out:
        return []
    cand = [p for p in out.split("\0") if p]
    try:
        r = subprocess.run(["git", "-C", str(main), "check-ignore", "-z", "--stdin"],
                           input="\0".join(cand), capture_output=True, text=True,
                           timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return []
    ignored = {p for p in r.stdout.split("\0") if p}
    return [p for p in cand if p in ignored and (main / p).is_file()]


def prepare_env(directory: Path, coordinator: Path) -> bool:
    """Готовить только активное зарегистрированное дерево. Не запускать код проекта."""
    if any(os.getenv(name) for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE")):
        return False
    pair = roots(directory)
    if not pair:
        return False
    tree, main = pair
    source, target = main / ".env", tree / ".env"
    if os.path.lexists(target) or source.is_symlink() or not source.is_file():
        return False
    common = git(coordinator, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not common or Path(common.rstrip("\n")).resolve() != (main / ".git").resolve():
        return False
    registered = git(main, "worktree", "list", "--porcelain", "-z")
    if not registered or f"worktree {tree}" not in registered.split("\0"):
        return False
    # check-ignore исключает и отслеживаемый файл, удалённый только с диска.
    if any(git(root, "check-ignore", "-q", "--", ".env") != "" for root in (main, tree)):
        return False
    if os.path.lexists(main / ".worktreeinclude") and ".env" not in included(main, ".env"):
        return False
    metadata = git(tree, "rev-parse", "--absolute-git-dir")
    if not metadata:
        return False
    # Публикуем готовую копию одним link без перезаписи. Временный файл
    # находится вне индекса, в служебном каталоге дерева, с правами 0600.
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
        info = os.fstat(src.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return False
        with tempfile.NamedTemporaryFile(dir=metadata.rstrip("\n")) as staged:
            shutil.copyfileobj(src, staged)
            staged.flush()
            try:
                os.link(staged.name, target)
            except FileExistsError:
                return False
            except OSError as error:
                if error.errno != errno.EXDEV:
                    raise
                # Git хранит метаданные на другом томе. У безымянной
                # копии на целевом томе до публикации нет пути для git add.
                directory_fd = os.open(tree, os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    fd = os.open(".", os.O_TMPFILE | os.O_WRONLY, 0o600, dir_fd=directory_fd)
                    with os.fdopen(fd, "wb") as local:
                        staged.seek(0)
                        shutil.copyfileobj(staged, local)
                        local.flush()
                        os.link(f"/proc/self/fd/{fd}", target.name, dst_dir_fd=directory_fd,
                                follow_symlinks=True)
                except FileExistsError:
                    return False
                finally:
                    os.close(directory_fd)
    return True


def fill(tree: Path, main: Path) -> list[str]:
    placed = [".env"] if prepare_env(tree, main) else []
    for rel in included(main):
        if rel == ".env" or (main / rel).is_symlink():
            continue
        dst = tree / rel
        if os.path.lexists(dst) or dst.parent.resolve() != dst.parent:
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            # O_EXCL: файл, появившийся между проверкой и записью, не затирается.
            fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, "wb") as out, open(main / rel, "rb") as src:
            shutil.copyfileobj(src, out)
        shutil.copymode(main / rel, dst)
        placed.append(rel)
    return placed


SETUP = ".opencode/worktree-setup"
FRESH_S = 600


def setup(tree: Path, main: Path) -> tuple[int, str] | None:
    """Запустить подготовку дерева. None — скрипта нет; иначе (код, хвост)."""
    script = tree / SETUP
    if not (script.is_file() and os.access(script, os.X_OK)):
        return None
    env = dict(os.environ, MUAGBA_MAIN_CHECKOUT=str(main), MUAGBA_WORKTREE=str(tree))
    try:
        limit = float(os.environ.get("MUAGBA_WORKTREE_SETUP_TIMEOUT") or 600)
    except ValueError:
        limit = 600.0
    try:
        r = subprocess.run([str(script)], cwd=tree, env=env, capture_output=True,
                           text=True, timeout=limit, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return 124, f"{SETUP}: не уложился в {int(limit)} с"
    except OSError as e:
        return 126, f"{SETUP}: не запустился: {e}"
    tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-15:])
    return r.returncode, tail


def fresh(tree: Path) -> bool:
    """Дерево заведено только что: файл .git моложе FRESH_S."""
    try:
        return time.time() - (tree / ".git").stat().st_mtime < FRESH_S
    except OSError:
        return False


def added_tree(command: str, cwd: Path, main: Path) -> Path | None:
    """При неоднозначном пути отложить подготовку до открытия самого дерева."""
    prefix, sep, command = command.strip().rpartition("&&")
    if re.search(r"[;&|()`$<>\n*?{}\[\]~#]", prefix + command):
        return None
    if sep:
        cd = shlex.split(prefix)
        if len(cd) != 2 or cd[0] != "cd" or not cd[1] or cd[1].startswith("-"):
            return None
        # CDPATH может выбрать другой каталог, а cd -L обрабатывает «..»
        # до перехода по ссылке. Подготовку в таких случаях выполнит само дерево.
        destination = cwd / cd[1]
        if os.environ.get("CDPATH") or destination != destination.resolve(strict=True):
            return None
        cwd = destination
    words = shlex.split(command)
    if not words or words.pop(0) != "git":
        return None
    while words[:1] == ["-C"] and len(words) >= 2:
        cwd = (cwd / words[1]).resolve(strict=True)
        words = words[2:]
    if words[:2] != ["worktree", "add"]:
        return None
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not common or Path(common.removesuffix("\n")) != main / ".git":
        return None
    args = iter(words[2:])
    for arg in args:
        if arg in ("-b", "-B", "--reason"):
            next(args, None)
        elif arg == "--":
            arg = next(args, "")
            break
        elif not arg.startswith("-"):
            break
        elif arg not in ("-q", "--quiet", "-d", "--detach", "-f", "--force", "--lock",
                         "--checkout", "--track", "--no-track", "--orphan", "--guess-remote") \
                and not arg.startswith(("-b", "-B", "--reason=", "--track=")):
            return None
    else:
        return None
    if not arg:
        return None
    tree = (cwd / arg).resolve(strict=True)
    registered = git(main, "worktree", "list", "--porcelain", "-z") or ""
    if f"worktree {tree}" in registered.split("\0") and roots(tree) == (tree, main):
        return tree
    return None


WORKTREE_ADD = re.compile(r"\bgit\b[^;&|\n]*\bworktree\s+add\b")


def cmd_hook() -> int:
    try:
        data = json.load(sys.stdin)
    except ValueError:
        return 0
    cmd = ((data.get("tool_input") or {}).get("command")) or ""
    response = data.get("tool_response")
    if isinstance(response, dict) and (response.get("exit_code") or response.get("interrupted")):
        return 0
    if not WORKTREE_ADD.search(cmd):
        return 0
    cwd = Path(data.get("cwd") or os.getcwd())
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not common or Path(common.strip()).name != ".git":
        return 0
    main = Path(common.removesuffix("\n")).parent
    tree = added_tree(cmd, cwd, main)
    if not tree or not fresh(tree):
        return 0
    placed = fill(tree, main)
    msgs = []
    if placed:
        msgs.append("База положила в рабочее дерево файлы окружения "
                    f"(копия основного checkout'а): {tree}: {', '.join(placed)}"
                    ". Копировать их руками не нужно.")
    res = setup(tree, main)
    if res is not None:
        code, tail = res
        result = "готово" if code == 0 else f"код {code}\n{tail}"
        msgs.append(f"База запустила {SETUP} в новом дереве: {tree}: {result}. "
                    "Повторять его руками не нужно, если он не упал.")
    if msgs:
        msg = " ".join(msgs)
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse",
                                                 "additionalContext": msg}},
                         ensure_ascii=False))
    return 0


def existing(p: Path) -> Path:
    while not p.is_dir() and p != p.parent:
        p = p.parent
    return p


def cmd_fill(path: str) -> int:
    r = roots(existing(Path(path)))
    if r:
        for rel in fill(*r):
            print(rel)
    return 0


def cmd_setup(path: str) -> int:
    r = roots(existing(Path(path)))
    if not r:
        return 0
    res = setup(*r)
    if res is None:
        return 0
    code, tail = res
    if code:
        print(tail)
    return code


def cmd_covers(path: str) -> int:
    p = Path(path)
    r = roots(existing(p.parent))
    if not r:
        return 1
    tree, main = r
    try:
        rel = p.resolve().relative_to(tree.resolve()).as_posix()
    except ValueError:
        return 1
    return 0 if rel in included(main) else 1


def main() -> int:
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == "env":
        prepare_env(Path(a[1]), Path(a[2]))
        return 0
    if a == ["hook"]:
        # Хук обязан быть no-op при любой беде: сбой копии не повод ронять ход.
        try:
            return cmd_hook()
        except Exception:
            return 0
    if len(a) == 2 and a[0] == "fill":
        return cmd_fill(a[1])
    if len(a) == 2 and a[0] == "setup":
        return cmd_setup(a[1])
    if len(a) == 2 and a[0] == "covers":
        return cmd_covers(a[1])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
