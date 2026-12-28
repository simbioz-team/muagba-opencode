"""Probe inherited static permissions without performing the guarded action."""
import json
from pathlib import Path
import runpy
import subprocess
import tempfile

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
