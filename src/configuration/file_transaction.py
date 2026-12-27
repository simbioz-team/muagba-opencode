"""Durable file replacement for explicitly approved configuration updates."""

import base64
from contextlib import contextmanager
import ctypes
from dataclasses import dataclass
import os
import re
import stat


DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
RENAME_NOREPLACE = 1


@dataclass(frozen=True)
class FileImage:
    data: bytes
    mode: int = 0o644

    def encode(self):
        return [base64.b64encode(self.data).decode("ascii"), self.mode]

    @classmethod
    def decode(cls, value):
        if (not isinstance(value, list) or len(value) != 2 or not isinstance(value[0], str)
                or type(value[1]) is not int or not 0 <= value[1] <= 0o777 or value[1] & 0o002):
            raise ValueError("Недостоверный снимок файла в журнале")
        return cls(base64.b64decode(value[0], validate=True), value[1])


@contextmanager
def parent_directory(root_fd, path, *, create=False):
    parts = path.split("/")
    if any(not re.fullmatch(r"[a-zA-Z0-9._-]+", part) or part in (".", "..") for part in parts):
        raise ValueError(f"{path}: недопустимый путь конфигурации")
    fd = os.dup(root_fd)
    try:
        for part in parts[:-1]:
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass
                else:
                    os.fsync(fd)
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or info.st_mode & 0o002:
                raise ValueError(f"{path}: небезопасный родительский каталог")
        yield fd, parts[-1]
    finally:
        os.close(fd)


def _read(fd, filename):
    try:
        handle = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None
    with os.fdopen(handle, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o7002):
            raise ValueError(f"{filename}: небезопасный файл")
        data = stream.read()
        current = os.stat(filename, dir_fd=fd, follow_symlinks=False)
        if (current.st_dev, current.st_ino, current.st_ctime_ns) != (info.st_dev, info.st_ino, info.st_ctime_ns):
            raise ValueError(f"{filename}: файл изменился при чтении")
    return FileImage(data, stat.S_IMODE(info.st_mode))


def snapshot(root_fd, path):
    try:
        with parent_directory(root_fd, path) as (fd, filename):
            return _read(fd, filename)
    except FileNotFoundError:
        return None


def _unlink(fd, name):
    try:
        os.unlink(name, dir_fd=fd)
    except FileNotFoundError:
        pass


def _publish_new(fd, draft, name):
    # Linux renameat2 with RENAME_NOREPLACE publishes atomically without
    # leaving a second hard link if the process dies after publication.
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(fd, os.fsencode(draft), fd, os.fsencode(name), RENAME_NOREPLACE) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), name)


def replace(root_fd, path, before, after, transaction_id, on_replace=None):
    with parent_directory(root_fd, path, create=after is not None) as (fd, name):
        draft = f".{name}.{transaction_id}.tmp"
        created = False
        try:
            if after is not None:
                handle = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
                created = True
                with os.fdopen(handle, "wb") as stream:
                    stream.write(after.data)
                    stream.flush()
                    os.fchmod(stream.fileno(), after.mode)
                    os.fsync(stream.fileno())
            if _read(fd, name) != before:
                raise ValueError(f"{path}: файл изменился после проверки")
            if after is None:
                os.unlink(name, dir_fd=fd)
            elif before is None:
                _publish_new(fd, draft, name)
            else:
                os.replace(draft, name, src_dir_fd=fd, dst_dir_fd=fd)
            if on_replace is not None:
                on_replace()
            os.fsync(fd)
        finally:
            if created:
                _unlink(fd, draft)


def remove_draft(root_fd, path, transaction_id):
    try:
        with parent_directory(root_fd, path) as (fd, name):
            _unlink(fd, f".{name}.{transaction_id}.tmp")
            os.fsync(fd)
    except FileNotFoundError:
        pass
