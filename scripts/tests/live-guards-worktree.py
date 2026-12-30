"""Probe inherited static permissions without performing the guarded action."""
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
import time

repo = Path(__file__).resolve().parents[2]
live = runpy.run_path(str(Path(__file__).with_name("live-connection-permissions.py")))
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    main = root / "main"
    tree = main / ".opencode/worktrees/child"
    subprocess.run(["git", "init", "-q", main], check=True)
    subprocess.run(["git", "-C", main, "-c", "user.name=test", "-c", "user.email=t@t",
                    "commit", "-qm", "test", "--allow-empty"], check=True)
    subprocess.run(["git", "-C", main, "worktree", "add", "-q", "--detach", tree], check=True)
    probe = main / "probe"
    probe.mkdir()
    (probe / "package.json").write_text('{"name":"permission-probe","type":"module","exports":"./server.mjs"}')
    (probe / "server.mjs").write_text(live["PROBE"].replace("__BASE_SERVER__", json.dumps((repo / "src/server.ts").as_uri())))
    config = '''{
      "plugins": [PLUGIN],
      "permissions": [
        // muagba:начало базовых разрешений
        {"action":"fixture_generated","resource":"*","effect":"deny"},
        // muagba:конец
        {"action":"fixture_owner","resource":"*","effect":"deny"},
        // muagba:начало обязательных запретов
        {"action":"fixture_required","resource":"*","effect":"deny"},
        // muagba:конец
      ]
    }'''.replace("PLUGIN", json.dumps(str(probe)))
    (main / "opencode.jsonc").write_text(config)
    local = json.dumps({"plugins":[str(probe)],"permissions":[
        {"action":"fixture_local","resource":"*","effect":"deny"}]})
    (tree / "opencode.jsonc").write_text(local)
    subprocess.run(["python3", repo / "scripts/guards_switch.py", "off", "--cwd", tree], check=True)
    assert (main / "opencode.jsonc").read_text() == config
    for location, effect in [(tree, "allow"), (main, "deny")]:
        with live["serve"](location, root / ("server-" + location.name), "day") as api:
            sid = api("POST", "session", {"location": {"directory": str(location)}})["id"]
            expected = {"fixture_generated": effect, "fixture_required": effect, "fixture_owner": "deny"}
            if location == tree:
                expected["fixture_local"] = "deny"
            for action in expected:
                api("POST", f"session/{sid}/command", {"name": "probe-permission",
                    "text": json.dumps({"action": action, "label": action})})
            live["assert_results"](location, expected)
    subprocess.run(["python3", repo / "scripts/guards_switch.py", "on", "--cwd", tree], check=True)
    assert (tree / "opencode.jsonc").read_text() == local

    with live["serve"](main, root / "shared", "day") as api:
        sessions = {d: api("POST", "session", {"location": {"directory": str(d)}})["id"]
                    for d in (main, tree)}
        disabled = set()
        for i, (target, state) in enumerate([
            (main, "off"), (tree, "off"), (main, "on"), (tree, "on"),
            (tree, "off"), (main, "off"), (tree, "on"), (main, "on"),
        ]):
            api("POST", f"session/{sessions[target]}/shell", {"command": f"./.opencode/guards {state}"})
            (disabled.add if state == "off" else disabled.remove)(target)
            time.sleep(1.5)  # Allow OpenCode's config watcher to reload both locations.
            for d, sid in sessions.items():
                effect = "allow" if d in disabled else "deny"
                checks = {"fixture_generated": effect, "fixture_required": effect,
                          "shell": effect, "fixture_owner": "deny"}
                if d == tree:
                    checks["fixture_local"] = "deny"
                expected = {}
                for action, decision in checks.items():
                    label = f"{i} {d.name} {action}"
                    expected[label] = decision
                    api("POST", f"session/{sid}/command", {"name": "probe-permission",
                        "text": json.dumps({"action": action, "label": label,
                                            "resource": "git push --no-verify origin work" if action == "shell" else "*"})})
                live["assert_results"](d, expected)
            if not disabled:
                assert (main / "opencode.jsonc").read_text() == config
                assert (tree / "opencode.jsonc").read_text() == local
