"""Exercise a real OpenCode shell call in a disposable linked checkout."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import runpy
import socket
import subprocess
import tempfile

repo = Path(__file__).resolve().parents[2]
live = runpy.run_path(str(Path(__file__).with_name("live-connection-permissions.py")))
command = "python3 probe.py"


def git(directory, *args):
    return subprocess.check_output(["git", "-C", directory, *args], text=True).strip()


def check(api, session, tree, label, count, expected, reply=None):
    path = f"session/{session}/permission"
    marker = tree / "runs.txt"
    before = git(tree, "rev-parse", "HEAD")
    with ThreadPoolExecutor() as pool:
        call = pool.submit(api, "POST", f"session/{session}/command", {
            "name": "probe-permission", "text": json.dumps({
                "action": "shell", "resource": command, "label": label, "admission": True})})
        if reply:
            pending = live["wait"](lambda: api("GET", path) or call.done(), label)
            assert isinstance(pending, list) and len(pending) == 1, (label, pending)
            question = pending[0]
            assert question["resources"] == [command], question
            action = "shell" if label.startswith("yaml-") else "muagba_project_operation"
            assert question["action"] == action, question
            assert marker.read_text() == "ran\n" * count
            api("POST", f"{path}/{question['id']}/reply", {"decision": reply})
        call.result()
    assert not api("GET", path)
    record = json.loads((tree / "probe.log").read_text().splitlines()[-1])
    assert (record["label"], record["effect"]) == (label, expected), record
    count += int(expected == "allow")
    assert marker.read_text() == "ran\n" * count, record
    assert (git(tree, "rev-parse", "HEAD") != before) == (expected == "allow"), record
    print(f"PASS {label}: {expected}, commits={count}")
    return count


with tempfile.TemporaryDirectory(prefix="v2-policy-") as temp, socket.socket() as listener:
    root = Path(temp)
    main, tree, plugin = root / "main", root / "tree", root / "plugin"
    main.mkdir()
    git(main, "init", "-q")
    git(main, "config", "user.name", "Fixture")
    git(main, "config", "user.email", "test@example.org")
    git(main, "commit", "--allow-empty", "-qm", "base")
    git(main, "worktree", "add", "-q", "--detach", str(tree))
    plugin.mkdir()
    (plugin / "package.json").write_text('{"name":"probe","type":"module","exports":"./server.mjs"}')
    (plugin / "server.mjs").write_text(live["PROBE"].replace("__BASE_SERVER__", json.dumps((repo / "src/server.ts").as_uri())))
    (tree / "opencode.jsonc").write_text(json.dumps({"plugins": [str(plugin)]}))
    (main / ".opencode").mkdir()
    (main / ".muagba/permissions").mkdir(parents=True)
    policy = main / ".opencode/permissions.json"
    layer = main / ".muagba/permissions/base.yaml"
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    (tree / "runs.txt").write_text("")
    (tree / "probe.py").write_text(f"""\
from pathlib import Path
import socket, subprocess
with socket.create_connection({listener.getsockname()!r}, timeout=2):
    pass
with Path("runs.txt").open("a") as out:
    out.write("ran\\n")
subprocess.run(["git", "add", "runs.txt"], check=True)
subprocess.run(["git", "commit", "-qm", "probe"], check=True)
""")
    count = 0
    for source in ("json", "yaml"):
        for effect in ("deny", "allow", "ask", "deny"):
            rules = {"version": 2, "allow": [], "ask": [], "deny": []}
            if source == "json":
                rules[effect] = [command]
            else:
                layer.write_text(f'version: 1\n{effect}: [{{shell: "{command}"}}]\n')
            policy.write_text(json.dumps(rules))
            label = f"{source}-{count}-{effect}"
            with live["serve"](tree, root / label, "day") as api:
                sid = api("POST", "session", {"location": {"directory": str(tree)},
                    "permissions": [{"action": "shell", "resource": command, "effect": "allow"}]})["id"]
                if effect == "ask":
                    for index, reply in enumerate(("reject", "once", "reject")):
                        expected = "allow" if reply == "once" else "deny"
                        count = check(api, sid, tree, f"{label}-{index}-{reply}", count, expected, reply)
                else:
                    count = check(api, sid, tree, label, count, effect)
                if effect == "allow":
                    restricted = api("POST", "session", {"location": {"directory": str(tree)},
                        "permissions": [{"action": "shell", "resource": command, "effect": "deny"}]})["id"]
                    count = check(api, restricted, tree, f"{label}-native-deny", count, "deny")
    assert count == 4
