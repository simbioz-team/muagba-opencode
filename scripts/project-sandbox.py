#!/usr/bin/python3 -I
"""Run the project's shell inside the assigned directory while guards are on."""

import json
import os
from pathlib import Path
import stat
import sys


def protected_mounts(paths):
    for path in paths:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or path.resolve(strict=True) != path:
            raise ValueError(f"{path}: expected an existing file without aliases")
        yield from ("--ro-bind", str(path), str(path))


def launch():
    root = Path(os.environ["MUAGBA_SANDBOX_ROOT"])
    cwd = Path.cwd()
    if root.resolve(strict=True) != root or not cwd.is_relative_to(root):
        raise ValueError("working directory outside the assignment")
    protected = [Path(path) for path in json.loads(os.environ["MUAGBA_SANDBOX_PROTECTED"])]
    if any(not path.is_relative_to(root) for path in protected):
        raise ValueError("protected path outside the assignment")

    bwrap = next((path for path in ("/usr/bin/bwrap", "/bin/bwrap") if os.access(path, os.X_OK)), None)
    if not bwrap:
        raise ValueError("install bubblewrap to use permissions version 2")
    shell = os.environ["MUAGBA_SANDBOX_SHELL"]
    if shell not in ("/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/sh", "/usr/bin/bash", "/usr/bin/zsh"):
        raise ValueError(f"unsupported sandbox shell: {shell}")

    args = [bwrap, "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            "--clearenv", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
            "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp", "--setenv", "PATH", "/usr/bin:/bin",
            "--setenv", "LANG", "C.UTF-8", "--setenv", "GIT_OPTIONAL_LOCKS", "0"]
    for folder in ("/usr", "/bin", "/lib", "/lib64"):
        if Path(folder).exists():
            args.extend(("--ro-bind", folder, folder))
    for folder in ("/etc/alternatives", "/etc/localtime"):
        if Path(folder).exists():
            args.extend(("--ro-bind", folder, folder))
    for folder in json.loads(os.environ.get("MUAGBA_SANDBOX_READONLY", "[]")):
        args.extend(("--ro-bind", folder, folder))
    args.extend(("--bind", str(root), str(root)))
    git_common = os.environ.get("MUAGBA_SANDBOX_GIT_COMMON")
    if git_common:
        # A linked checkout may read objects and refs; the common repository
        # belongs to several checkouts and must not be writable in any of them.
        args.extend(("--ro-bind", git_common, git_common))
    for folder in json.loads(os.environ.get("MUAGBA_SANDBOX_RUNTIME_PATHS", "[]")):
        if Path(folder).resolve(strict=True) != Path(folder):
            raise ValueError(f"{folder}: runtime directory must not use a symlink")
        args.extend(("--ro-bind", folder, folder))
    args.extend(protected_mounts(protected))
    for name in ("MUAGBA_GATE_EVENT", "MUAGBA_GATE_TIMEOUT"):
        if name in os.environ:
            args.extend(("--setenv", name, os.environ[name]))
    args.extend(("--chdir", str(cwd), "--", shell, *sys.argv[1:]))
    os.execv(bwrap, args)


if __name__ == "__main__":
    try:
        launch()
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"MUAGBA: shell isolation unavailable: {error}")
