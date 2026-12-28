"""Координация запусков с обновлением профиля проверок."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import subprocess

from src.checks.plan import git
from src.configuration.file_transaction import DIR_FLAGS


PENDING = "muagba-checks-pending.json"
UNIFIED_UPDATE = json.loads((Path(__file__).parents[1] / "configuration/update-marker.json").read_bytes())


def require_complete_configuration(root):
    if os.path.lexists(root / UNIFIED_UPDATE["path"]):
        raise ValueError(UNIFIED_UPDATE["message"])


def git_directories(root):
    try:
        top, tree, project = git(
            root, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir",
        ).splitlines()
    except subprocess.CalledProcessError:
        return None
    if Path(os.fsdecode(top)).resolve() != root:
        return None
    return Path(os.fsdecode(tree)).resolve(strict=True), Path(os.fsdecode(project)).resolve(strict=True)


@contextmanager
def lock_directory(path, *, exclusive):
    fd = os.open(path, DIR_FLAGS)
    try:
        if os.fstat(fd).st_uid != os.getuid() or os.fstat(fd).st_mode & 0o002:
            raise ValueError(f"{path}: небезопасный каталог Git")
        try:
            fcntl.flock(fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError(f"{path}: уже выполняется проверка или обновление профиля") from error
        yield fd
    finally:
        os.close(fd)


@contextmanager
def checks_reader(root):
    directories = git_directories(root)
    if not directories:
        with lock_directory(root, exclusive=False):
            require_complete_configuration(root)
            yield
        return
    tree, _ = directories
    with lock_directory(tree, exclusive=False):
        require_complete_configuration(root)
        if os.path.lexists(tree / PENDING):
            raise ValueError("Профиль проверок: незавершённое обновление; выполните checks.update recover")
        yield
