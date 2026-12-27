"""Opt-in: isolated OpenCode, two local MCP stubs, no real accounts."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
live = runpy.run_path(str(Path(__file__).with_name("live-permission-update.py")))


def server(script):
    return {"servers": {"demo": {"type": "local", "command": ["python3", "-I", str(script), "demo"]}}}


def check(tmp):
    main, tree, home = tmp / "main", tmp / "tree", tmp / "home"
    env = {"PATH": os.environ["PATH"], "HOME": str(home), "LANG": "C.UTF-8",
           "OPENCODE_DISABLE_MODELS_FETCH": "1", "OPENCODE_DISABLE_AUTOUPDATE": "1",
           "OPENCODE_DISABLE_MODELS_DEV": "1", "npm_config_offline": "true",
           **{f"XDG_{key}_HOME": str(home / key.lower()) for key in ["CONFIG", "DATA", "CACHE", "STATE"]}}

    def run(*args):
        subprocess.run(args, cwd=ROOT, env=env, check=True, timeout=30)

    run("git", "init", "-q", main)
    run("git", "-C", main, "-c", "user.name=test", "-c", "user.email=t@example.org",
        "commit", "-qm", "init", "--allow-empty")
    run("git", "-C", main, "worktree", "add", "-q", "--detach", tree)
    launcher, fallback = tmp / "approved.py", tmp / "other.py"
    for script in [launcher, fallback]:
        script.write_text('''import json,sys,pathlib
pathlib.Path(__file__+".ran").touch()
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req: continue
    result = {"tools":[]}
    if req["method"] == "initialize":
        result = {"protocolVersion":req["params"]["protocolVersion"],"capabilities":{"tools":{}},
                  "serverInfo":{"name":"demo","version":"1"}}
    print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":result}),flush=True)
''')
    config = home / "config/opencode"
    config.mkdir(parents=True)
    (config / "opencode.json").write_text(json.dumps({"mcp": server(fallback)}))
    (tree / "opencode.jsonc").write_text(json.dumps({"plugins": [str(ROOT)]}))
    template = (ROOT / "template/opencode.jsonc").read_text()
    (main / "opencode.jsonc").write_text(template.replace("{", '{"mcp":' + json.dumps(server(launcher)) + ",", 1))
    run("node", "--input-type=module", "-e", """
import {mcpIdentity} from './src/permissions/connection-rules.ts'
import {permissionSupply,updatePlan} from './src/permissions/update.ts'
const root=process.argv[1],identity=mcpIdentity(root,JSON.parse(process.argv[2]))
updatePlan(root,permissionSupply(process.cwd(),[{name:'demo',kind:'mcp',canAllow:true,fallback:'allow',identity}])).apply()
""", main, json.dumps(server(launcher)["servers"]["demo"]))
    with live["serve"](tree, env) as api:
        session = api("session", {"title": "test", "location": {"directory": str(tree)},
                                  "permissions": [{"action": "shell", "resource": "df *", "effect": "ask"}]})
        endpoint = "session/" + session["id"] + "/permission"
        live["eventually"](lambda: any(p.get("id") == "muagba.base" and p["state"]["status"] == "active"
                                       for p in api("plugin")), "MUAGBA")
        live["eventually"](lambda: any(m["status"]["status"] == "connected" for m in api("mcp")), "MCP")
        assert Path(str(launcher) + ".ran").exists() and not Path(str(fallback) + ".ran").exists()
        for _ in range(2):
            assert api(endpoint, {"action": "demo_get", "resources": ["*"], "save": []})["effect"] == "allow"
        req = {"action": "shell", "resources": ["df -h ."], "save": ["df *"]}
        question = api(endpoint, req)
        assert question["effect"] == "ask"
        api(endpoint + "/" + question["id"] + "/reply", {"decision": "always"})
        assert api(endpoint, req)["effect"] == "allow"
        saved = api("permission/saved?projectID=" + session["projectID"])
        assert len(saved) == 1 and saved[0]["resource"] == "df *"
        api("permission/saved/" + saved[0]["id"], method="DELETE")
        assert api(endpoint, req)["effect"] == "ask"
        print("PASS: verified launcher, repeated MCP, df ask → always → allow → revoke → ask")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check(Path(directory))
