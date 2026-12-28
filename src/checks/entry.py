"""Штатный запуск профиля из проектного .opencode/check.sh."""

import os
import sys

from src.checks.workflow import main


def launcher(project, args):
    os.chdir(project)
    if args and args[0] in ("--event", "--level", "--entry"):
        return main(args)
    ready = bool(args and args[0] == "--ready")
    turn = os.environ.get("MUAGBA_GATE_EVENT") in ("Stop", "SubagentStop")
    entry = "ready" if ready else "turn" if turn else "manual"
    comparison = []
    if entry != "manual":
        if base := os.environ.get("MUAGBA_GATE_BASE"):
            comparison = ["--base", base]
        elif changed := os.environ.get("MUAGBA_GATE_CHANGED"):
            comparison = ["--changed", changed]
    return main(["--entry", entry, *comparison, *args[1 if ready else 0:]])


if __name__ == "__main__":
    sys.exit(launcher(sys.argv[1], sys.argv[2:]))
