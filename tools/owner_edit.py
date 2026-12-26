"""Owner-only CLI: preview exact UTF-8 line replacements; --apply writes one file.

Both paths are relative to the script's repository. Run in a trusted, idle tree.
Line numbers start at 1; old/new omit the existing line ending.
"""

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import stat


ROOT = Path(__file__).resolve().parents[1]
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


@contextmanager
def parent(path: str):
    parts = path.split("/")
    if not path.isprintable() or "\\" in path or any(
        part.casefold() in {"", ".", "..", ".git"} for part in parts
    ):
        raise ValueError("Unsafe path")
    directory = os.open(ROOT, DIRECTORY)
    try:
        for part in parts[:-1]:
            child = os.open(part, DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
        yield directory, parts[-1]
    finally:
        os.close(directory)


def read_file(directory: int, name: str) -> tuple[bytes, os.stat_result]:
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Expected a regular file without links")
        return stream.read(), info


def replacements(raw: bytes, edits: list) -> tuple[bytes, str]:
    lines = raw.decode("utf-8").split("\n")
    if b"\0" in raw or not isinstance(edits, list) or not edits:
        raise ValueError("Expected text and nonempty edits")
    diff = []
    previous = 0
    for edit in edits:
        number, old, new = edit["line"], edit["old"], edit["new"]
        if type(number) is not int or not previous < number <= len(lines):
            raise ValueError("Expected unique, ascending line numbers")
        line = lines[number - 1]
        ending = "\r" if line.endswith("\r") else ""
        if not all(isinstance(s, str) and s.replace("\t", "").isprintable() for s in (old, new)):
            raise ValueError("Invalid line text")
        if old == new or line != old + ending or (number == len(lines) and not line):
            raise ValueError(f"Invalid replacement at line {number}")
        lines[number - 1] = new + ending
        diff.append(f"@@ -{number} +{number} @@\n")
        suffix = ending + "\n" if number < len(lines) else "\n\\ No newline at end of file\n"
        diff.extend(["-" + old + suffix, "+" + new + suffix])
        previous = number
    return "\n".join(lines).encode(), "".join(diff)


def replace(directory: int, name: str, data: bytes, original: tuple[bytes, os.stat_result]):
    temp = ".owner-edit-" + secrets.token_hex(16)
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fchmod(fd, stat.S_IMODE(original[1].st_mode))
            os.fsync(fd)
        current, info = read_file(directory, name)
        if current != original[0] or not os.path.samestat(info, original[1]) or info.st_mode != original[1].st_mode:
            raise ValueError("Target changed during edit")
        os.replace(temp, name, src_dir_fd=directory, dst_dir_fd=directory)
    except BaseException:
        os.unlink(temp, dir_fd=directory)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("plan")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        with parent(args.plan) as source:
            plan = json.loads(read_file(*source)[0])
        path = plan["path"]
        with parent(path) as (directory, name):
            original = read_file(directory, name)
            if hashlib.sha256(original[0]).hexdigest() != plan["sha256"]:
                raise ValueError("SHA-256 mismatch; changed or already applied")
            data, diff = replacements(original[0], plan["edits"])
            print(f"--- a/{path}\n+++ b/{path}\n{diff}", end="", flush=True)
            if args.apply:
                replace(directory, name, data, original)
    except (AttributeError, KeyError, TypeError, ValueError, OSError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
