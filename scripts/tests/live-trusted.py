"""Opt-in OpenCode check without a model. Add --auto to exercise the TUI using tmux."""

import argparse
import json
import os
import runpy
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

repo = Path(__file__).resolve().parents[2]
live = runpy.run_path(str(Path(__file__).with_name("live-connection-permissions.py")))


def install(root, project):
    subprocess.run(["git", "init", "-q", project], check=True)
    plugin = root / "probe"
    plugin.mkdir()
    (plugin / "package.json").write_text('{"name":"probe","type":"module","exports":"./server.mjs"}')
    source = live["PROBE"].replace("__BASE_SERVER__", json.dumps((repo / "src/server.ts").as_uri()))
    source = source.replace('"python3 probe.py"].includes', '"fixturecli", "fixturecli | head -1", "fixturecli native", '
                            '"fixturecli private", "fixturecli private | head -1", '
                            '"fixturecli both", "fixturecli both | head -1"].includes')
    source = source.replace('id:"probe-call"', 'id:crypto.randomUUID()')
    source = source.replace("        const origin =", """
        if (action === "automation_create") {
          const tool = (await ctx.tool.list()).find(t=>t.id===action)
          // The local MCP double's "read" isn't on the owner's list of known reads.
          const input = {name:"fixture", trigger:{type:"at",at:"in 2 hours"},
                         action:{type:"code",code:"return await tools.narta.read({})"}}
          const call = {sessionID, agent:"build", tool:action, id:crypto.randomUUID(), messageID:"probe-message",input}
          for (const hook of before) await hook(call)
          await tool.execute(input,{...call,progress:async()=>{},signal:new AbortController().signal})
          return log("allow")
        }
        const origin =""")
    # A non-required control proves the connected client really approves prompts.
    source = source.replace("  await ctx.command.transform", """
  await ctx.permission.hook("evaluate", event=>{
    if(event.action==="fixture_control" && event.effect==="allow") event.effect="ask"
  })
  await ctx.command.transform""")
    (plugin / "server.mjs").write_text(source)
    binary = project / "fixturecli"
    binary.write_text("#!/bin/sh\necho fixture\n")
    binary.chmod(0o700)
    server = project / "fixture.py"
    server.write_text(live["MCP"])
    servers = {name: {"type": "local", "command": ["python3", str(server), name]}
               for name in ("narta", "narta-agent")}
    rules = [{"action": "shell", "resource": "fixturecli " + arg, "effect": "ask"} for arg in ("native", "both")]
    rules.append({"action": "fixture_native", "resource": "*", "effect": "ask"})
    (project / "opencode.jsonc").write_text(json.dumps({"plugins": [str(plugin)], "mcp": {"servers": servers},
                                                       "permissions": rules}))
    policy = project / ".muagba/permissions"
    policy.mkdir(parents=True)
    (policy / "base.yaml").write_text("version: 1\nunmatched: allow\n"
                                      "ask: [{shell: 'fixturecli private'}, {shell: 'fixturecli both'}, "
                                      "{tool: fixture_confirm}, {tool: muagba_setup_configuration}]\n"
                                      "deny: [{tool: fixture_blocked}]\n")
    subprocess.run(["node", "--input-type=module", "-e", """
        import {updatePlan,permissionSupply} from './src/permissions/update.ts'
        import {available} from './src/permissions/update-rows.ts'
        const supply=permissionSupply(process.cwd(),[])
        const plan=updatePlan(process.argv[1],supply)
        plan.commit(false,new Set(plan.display().filter(available)))
        if (updatePlan(process.argv[1],supply).pending) throw Error("non-empty repeat plan")
    """, project], cwd=repo, check=True, env={**os.environ, "XDG_STATE_HOME": str(root / "state")})


def check(api, project, sid, action, resource="*", *, prompts=0, deny=False, direct=False):
    endpoint = f"session/{sid}/permission"
    body = {"action": action, "resource": resource, "label": action, "admission": not direct,
            "nested": not direct and action != "shell"}
    seen = []
    automation = None
    with ThreadPoolExecutor() as pool:
        call = pool.submit(api, "POST", f"session/{sid}/command",
                           {"name": "probe-permission", "text": json.dumps(body)})
        while not call.done():
            pending = live["wait"](lambda: api("GET", endpoint) or call.done(), action)
            if pending is True:
                break
            for q in pending:
                seen.append((q["action"], (q.get("metadata") or {}).get("required")))
                automation = (q.get("metadata") or {}).get("automation")
                accept = not deny and len(seen) <= prompts
                api("POST", f"{endpoint}/{q['id']}/reply", {"decision": "once" if accept else "reject"})
        call.result()
    result = json.loads((project / "probe.log").read_text().splitlines()[-1])
    if action == "automation_create":
        assert seen == [("narta_read", True)], seen
        assert automation == "fixture"
    assert len(seen) == prompts and all(required is True for _, required in seen), (action, resource, seen)
    assert result["label"] == action and result["effect"] == ("deny" if deny else "allow"), result
    print("PASS", action, resource, seen)


def check_auto(api, project, sid, home):
    service = json.loads((home / "state/opencode/service.json").read_text())
    env = dict(HOME=str(home), XDG_CONFIG_HOME=str(home / "config"), XDG_CACHE_HOME=str(home / "cache"),
               XDG_DATA_HOME=str(home.parent / "data"), XDG_STATE_HOME=str(home / "state"), PATH=os.environ["PATH"],
               LANG="C.UTF-8", TERM="xterm-256color", OPENCODE_PASSWORD=service["password"],
               OPENCODE_DISABLE_MODELS_DEV="1", OPENCODE_DISABLE_AUTOUPDATE="1")

    def tm(*args):
        return subprocess.check_output(["tmux", "-S", str(home / "tmux"), *args], cwd=project, env=env,
                                       text=True, timeout=10)

    def call(action, resource="*", direct=False):
        body = dict(action=action, resource=resource, label=action, admission=not direct,
                    nested=not direct and action != "shell")
        api("POST", f"session/{sid}/command", {"name": "probe-permission", "text": json.dumps(body)})
        result = json.loads((project / "probe.log").read_text().splitlines()[-1])
        assert result["label"] == action, result
        return result["effect"]

    endpoint = f"session/{sid}/permission"
    tm("new-session", "-d", "-x", "148", "-y", "50", "opencode", "--server", service["url"], "--session", sid, "--auto")
    try:
        live["wait"](lambda: "ctrl+p" in tm("capture-pane", "-p"), "TUI")
        assert call("fixture_control") == "allow"
        with ThreadPoolExecutor() as pool:
            for action, resource, direct in (
                ("narta_update_task", "*", True), ("fixture_confirm", "*", True), ("fixture_native", "*", True),
                ("narta_update_task", "*", False), ("automation_create", "*", False),
                ("shell", "fixturecli native", False), ("shell", "fixturecli both | head -1", False),
            ):
                work = pool.submit(call, action, resource, direct)
                pending = live["wait"](lambda: api("GET", endpoint) or work.done(), "mandatory approval")
                assert isinstance(pending, list) and len(pending) == 1, pending
                key = pending[0]["id"]
                try:
                    assert pending[0]["metadata"]["required"] is True
                    if action == "automation_create":
                        assert pending[0]["metadata"].get("automation") == "fixture"
                    assert call("fixture_control") == "allow"
                    assert [q["id"] for q in api("GET", endpoint)] == [key]
                finally:
                    api("POST", f"{endpoint}/{key}/reply", {"decision": "reject"})
                assert work.result() == "deny"
                print("PASS --auto approved control only", action, resource, "direct" if direct else "tool")
    finally:
        tm("kill-server")


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--auto", action="store_true")
args = parser.parse_args()
with tempfile.TemporaryDirectory(prefix="muagba-trusted-") as directory:
    root = Path(directory)
    project = root / "project"
    install(root, project)
    with live["serve"](project, root / "home", "day", register=True, bin_dir=project) as api:
        session = api("POST", "session", {"location": {"directory": str(project)}})
        sid = session["id"]
        live["wait"](lambda: len([x for x in api("GET", "mcp") if x["status"]["status"] == "connected"]) == 2,
                     "fixture MCP")
        for action in ("fixture_new", "muagba_new", "opencode_new", "narta_get_task", "narta-agent_update_task"):
            check(api, project, sid, action)
        check(api, project, sid, "fixture_blocked", deny=True)
        # Evaluate native precedence without executing any of these commands.
        for cmd in ("find -L /tmp", "find $dir ~/src", "cat $file ~/notes"):
            check(api, project, sid, "shell", cmd, direct=True, prompts=1, deny=True)
        for cmd in ("find /tmp", "cat ~/notes"):
            check(api, project, sid, "shell", cmd, direct=True)
        check(api, project, sid, "automation_create", prompts=1, deny=True)
        for cmd in ("fixturecli", "fixturecli | head -1"):
            check(api, project, sid, "shell", cmd)
        for action, resource in (("narta_update_task", "*"), ("shell", "fixturecli private"),
                                 ("shell", "fixturecli native")):
            check(api, project, sid, action, resource, prompts=1, deny=True)
        for _ in range(2):
            check(api, project, sid, "fixture_confirm", prompts=1)
            check(api, project, sid, "muagba_setup_configuration", prompts=1)
            check(api, project, sid, "narta_update_task", prompts=1)
            check(api, project, sid, "shell", "fixturecli private", prompts=1)
            check(api, project, sid, "shell", "fixturecli private | head -1", prompts=1)
            check(api, project, sid, "shell", "fixturecli native", prompts=1)
            check(api, project, sid, "shell", "fixturecli both", prompts=1)
            check(api, project, sid, "shell", "fixturecli both | head -1", prompts=1)
        if args.auto:
            check_auto(api, project, sid, root / "home")
        assert not api("GET", f"permission/saved?projectID={session['projectID']}")
