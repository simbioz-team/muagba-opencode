"""Manual integration check with an isolated OpenCode TUI in tmux."""
import json
import os
import re
import shutil
from pathlib import Path
import subprocess
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]


def check(home):
    env = dict(HOME=str(home), PATH=os.environ["PATH"], LANG="C.UTF-8", TERM="xterm-256color",
               OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_MODELS_DEV="1")
    project = home / "project"
    (project / ".opencode").mkdir(parents=True)
    template = (ROOT / "template/opencode.jsonc").read_text()
    plugin = home / "plugin"
    shutil.copytree(ROOT / "src", plugin / "src")
    for name in ("package.json", "agents", "template", "node_modules", "sync", "scripts"):
        (plugin / name).symlink_to(ROOT / name)
    (project / "opencode.jsonc").write_text(template.replace("{", '{"plugins":[' + json.dumps(str(plugin)) + '],', 1))

    def run(*args):
        return subprocess.check_output(args, env=env, cwd=project, text=True, timeout=15)

    run("git", "init", "-q")
    run("git", "-c", "user.name=test", "-c", "user.email=test@test.test", "commit", "-qm", "test", "--allow-empty")

    def tm(*args):
        return run("tmux", "-S", str(home / "socket"), *args)

    def wait_for(predicate):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if predicate(tm("capture-pane", "-p")):
                return
            time.sleep(0.1)
        raise AssertionError(tm("capture-pane", "-p"))

    def open_form():
        tm("send-keys", "/muagba-base/permissions-update enable")
        wait_for(lambda screen: "permissions-update enable" in screen)
        time.sleep(0.6)  # Let the slash-command picker settle before Enter.
        tm("send-keys", "Enter")
        wait_for(lambda screen: "Отмена без записи" in screen and "Принять всё" in screen
                 and "Отклонить всё" in screen)

    tm("new-session", "-d", "-x", "100", "-y", "25", "opencode", "--standalone")
    try:
        wait_for(lambda screen: "ctrl+p" in screen)
        time.sleep(3)  # Server plugins load after the home screen appears.
        base = project / ".muagba/defaults/permissions/base.yaml"
        open_form()
        tm("send-keys", "F4")
        wait_for(lambda screen: "План обновления ·" in screen and "Предыдущее решение" in screen
                 and "[+] 1." in screen and "[=]" not in screen)
        first = int(re.search(r"\[\+\] (\d+)\. .*permissions/base.yaml", tm("capture-pane", "-p"))[1])
        day = None
        for _ in range(60):
            match = re.search(r"\[\+\] (\d+)\. .*permissions/day.yaml", tm("capture-pane", "-p"))
            if match:
                day = int(match[1])
            if "reviewer-deep.yaml" in tm("capture-pane", "-p"):
                break
            tm("send-keys", "Down", "Down", "Down")
            time.sleep(0.1)
        wait_for(lambda screen: "reviewer-deep.yaml" in screen)
        colors = tm("capture-pane", "-p", "-e")
        assert "38;2;87;202;131m[+]" in colors
        reviewer = re.search(r"\[\+\] (\d+)\. .*roles/reviewer-deep.yaml", tm("capture-pane", "-p"))[1]
        tm("send-keys", "Escape")
        wait_for(lambda screen: "План обновления ·" not in screen and "Отмена без записи" in screen)
        assert not base.exists()
        tm("send-keys", "Enter", "Enter", "Enter")
        wait_for(lambda screen: "обновление отменено" in screen)
        assert not base.exists()
        open_form()
        tm("send-keys", "Down", "Down", "Down", "Down", "Enter")
        assert day and day > first
        tm("send-keys", "-l", f"{first}-{day}, {reviewer}")
        tm("send-keys", "Enter", "Enter")
        role = base.parent / "roles/reviewer-deep.yaml"
        wait_for(lambda screen: "Обновление применено частично" in screen)
        assert base.exists()
        assert role.exists() and (base.parent / "day.yaml").exists() and not (base.parent / "night.yaml").exists()
        role.write_text("version: 1\ndeny: [{edit: fixture}]\n")
        (plugin / "src/permissions/defaults/update.yaml").write_text("remove: [{edit: fixture}]\n")
        open_form()
        tm("send-keys", "F4")
        wait_for(lambda screen: "План обновления ·" in screen)
        wait_for(lambda screen: "edit fixture" in screen and "конфликт" in screen)
        colors = tm("capture-pane", "-p", "-e")
        assert "38;2;193;139;255m[−]" in colors and "255;104;104" in colors, colors
        tm("send-keys", "Escape")
        wait_for(lambda screen: "План обновления ·" not in screen and "Отмена без записи" in screen)
        tm("send-keys", "Down", "Enter", "Enter", "Enter")
        wait_for(lambda screen: "fixture" not in role.read_text() and
                 ("MUAGBA обновлена" in screen or screen.count("Обновление применено частично") == 2))
        assert not (base.parent / "night.yaml").exists()
        assert "fixture" not in role.read_text()
        print("PASS OpenCode TUI: F4, colors, cancel, range, history, conflict and accept all")
    finally:
        tm("kill-server")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
