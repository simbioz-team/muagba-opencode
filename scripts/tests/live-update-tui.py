"""Manual integration check with an isolated OpenCode TUI in tmux."""
import json
import os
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
    (project / "opencode.jsonc").write_text(template.replace("{", '{"plugins":[' + json.dumps(str(ROOT)) + '],', 1))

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
        wait_for(lambda screen: "Оставить как есть" in screen and "Подтверждаю весь план" in screen)

    tm("new-session", "-d", "-x", "100", "-y", "25", "opencode", "--standalone")
    try:
        wait_for(lambda screen: "ctrl+p" in screen)
        time.sleep(3)  # Server plugins load after the home screen appears.
        base = project / ".muagba/defaults/permissions/base.yaml"
        open_form()
        tm("send-keys", "F4")
        wait_for(lambda screen: "План разрешений ·" in screen and "base.yaml" in screen)
        tm("send-keys", "End")
        wait_for(lambda screen: "reviewer-deep.yaml" in screen)
        tm("send-keys", "Escape")
        wait_for(lambda screen: "План разрешений ·" not in screen and "Оставить как есть" in screen)
        assert not base.exists()
        tm("send-keys", "Enter")
        wait_for(lambda screen: "обновление отменено" in screen)
        assert not base.exists()
        open_form()
        tm("send-keys", "Down", "Enter")
        wait_for(lambda screen: base.exists() and "Подтверждаю весь план" not in screen)
        print("PASS OpenCode TUI: visible choices, F4 plan and scroll, safe default, cancel, reopen and apply")
    finally:
        tm("kill-server")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
