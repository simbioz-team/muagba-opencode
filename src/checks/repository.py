"""Быстрая проверка синтаксиса файлов из Git и раскладки репозитория."""

import json
import os
from pathlib import Path
import subprocess
import sys


def main():
    files = os.fsdecode(subprocess.check_output(["git", "ls-files", "-z"])).split("\0")
    for name in filter(None, files):
        file = Path(name)
        if not file.is_file():
            continue
        try:
            if file.suffix == ".py":
                compile(file.read_bytes(), name, "exec")
            elif file.suffix == ".json":
                json.loads(file.read_text(encoding="utf-8"))
            elif file.suffix == ".sh":
                subprocess.run(["bash", "-n", name], check=True)
        except (OSError, ValueError, SyntaxError, subprocess.SubprocessError) as exc:
            print(f"{name}: {exc}", file=sys.stderr)
            return 1
    return subprocess.run(["bash", "scripts/tests/paths.sh"], check=False).returncode


if __name__ == "__main__":
    sys.exit(main())
