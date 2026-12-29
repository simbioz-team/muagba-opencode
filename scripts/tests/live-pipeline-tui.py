"""Verify the rendered terminal, including history, without a model request."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]


def check(home, plugin=ROOT):
    project = home / "project"
    env = dict(
        HOME=str(home),
        PATH=os.environ["PATH"],
        LANG="C.UTF-8",
        TERM="xterm-256color",
        OPENCODE_DISABLE_AUTOUPDATE="1",
        OPENCODE_DISABLE_MODELS_FETCH="1",
    )
    shutil.copytree(
        ROOT / ".muagba",
        project / ".muagba",
        ignore=shutil.ignore_patterns("runtime", "local"),
    )
    (project / ".opencode").mkdir()
    shutil.copy(ROOT / ".opencode/check.sh", project / ".opencode/check.sh")
    (project / "opencode.jsonc").write_text(json.dumps({"plugins": [str(plugin)]}))
    workflow = project / ".muagba/checks/workflow.yaml"
    subprocess.run(["git", "init", "-q"], cwd=project, check=True)

    def tm(*args):
        return subprocess.check_output(
            ["tmux", "-S", str(home / "socket"), *args],
            cwd=project,
            env=env,
            text=True,
            timeout=15,
        )

    def wait(*markers):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            screen = tm("capture-pane", "-p")
            if all(marker in screen for marker in markers):
                return screen
            time.sleep(0.1)
        raise AssertionError(
            (
                markers,
                "\n".join(
                    line.rstrip() for line in screen.splitlines() if line.strip()
                )[-1800:],
            )
        )

    def command(mode):
        text = "/muagba-pipeline " + mode
        tm("send-keys", "-l", text)
        wait(text.strip())
        time.sleep(0.6)
        tm("send-keys", "Enter")

    def exit_chat():
        tm("send-keys", "C-d")
        wait("CHAT_EXITED")

    tm(
        "new-session",
        "-d",
        "-x",
        "140",
        "-y",
        "115",
        "sh",
        "-c",
        "opencode --standalone; echo CHAT_EXITED; read next; opencode --standalone --continue; echo CHAT_EXITED; read next",
    )
    try:
        wait("ctrl+p")
        time.sleep(3)
        command("")
        wait("Отмена без записи")
        tm("send-keys", "Escape")
        wait("обновление отменено")
        screen = wait(
            "agent_turn_completed", "merge_to_main", "Подтверждённые проблемы"
        )
        print("\n".join(line.rstrip() for line in screen.splitlines() if "◆" in line))
        exit_chat()
        tm("send-keys", "Enter")
        wait("agent_turn_completed", "merge_to_main", "Подтверждённые проблемы")
        print("PASS reopened transcript")
        wait("Отмена без записи")
        tm("send-keys", "Escape")
        time.sleep(0.5)
        command("details")
        wait("Источники и условия", "База сравнения")
        workflow.write_text("task_completed: {group: ghost}\n")
        command("audit")
        wait("ghost отсутствует в groups.yaml")
        print("PASS details and fresh audit")
        original = "merge_to_main: {group: release, scope: affected}\n"
        workflow.write_text(original)
        command("fix")
        wait("Включить в предпросмотр")
        tm("send-keys", "Down", "Enter", "Enter")
        screen = wait(
            "Применить", "-merge_to_main:", "+merge_to_main:", "workflow.yaml"
        )
        print(
            "\n".join(
                line.rstrip() for line in screen.splitlines() if "scope:" in line
            )[-500:]
        )
        assert workflow.read_text() == original
        tm("send-keys", "Enter", "Enter")
        wait("Отменено. Без записи.")
        assert workflow.read_text() == original
        print("PASS preview before confirmation and cancel")
        exit_chat()
    finally:
        tm("kill-server")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
