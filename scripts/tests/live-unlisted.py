"""Verify project-scoped fallback approvals through the OpenCode permission API."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
from permission_cases import cases, exceptions, prepare

repo = Path(__file__).resolve().parents[2]
sample, scripts, remaining, mcp_rows = cases(*map(Path, sys.argv[1:])) if len(sys.argv) > 1 else ({}, {}, {}, {})
live = runpy.run_path(str(Path(__file__).with_name("live-connection-permissions.py")))
reads = ("describe_kind", "goal_tree", "search_tasks", "get_task", "allowed_statuses",
         "task_history", "read_project", "read_question")


def check(action, resource, reply=None, *, admission=True):
    endpoint = f"session/{sid}/permission"
    with ThreadPoolExecutor() as pool:
        call = pool.submit(api, "POST", f"session/{sid}/command", {
            "name": "probe-permission", "text": json.dumps({
                "action": action, "resource": resource, "label": action, "admission": admission})})
        pending = live["wait"](lambda: api("GET", endpoint) or call.done(), action)
        if reply:
            assert isinstance(pending, list) and len(pending) == 1, pending
            q = pending[0]
            assert q["action"] == action, q
            api("POST", f"{endpoint}/{q['id']}/reply", {"decision": reply})
        else:
            if isinstance(pending, list):
                api("POST", f"{endpoint}/{pending[0]['id']}/reply", {"decision": "reject"})
            assert pending is True, pending
        call.result()
    result = json.loads((project / "probe.log").read_text().splitlines()[-1])
    assert result["effect"] == ("deny" if reply == "reject" else "allow"), result
    print("PASS", action, resource if not sample else "", reply or "no prompt")


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    project = root / "sandbox/checkout/project"
    project.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", project], check=True)
    plugin = root / "plugin"
    plugin.mkdir()
    (plugin / "package.json").write_text('{"name":"probe","type":"module","exports":"./server.mjs"}')
    probe = live["PROBE"].replace("__BASE_SERVER__", json.dumps((repo / "src/server.ts").as_uri()))
    if sample:
        probe = probe.replace('["guards off",', '[' + json.dumps(list(sample.values()))[1:-1] + ', "guards off",')
    probe = probe.replace('"python3 probe.py"].includes',
                          '"fixturecli inspect", "fixturecli list", "fixturecli2 list", "git version", "git help -a", '
                          '"rg version sample", "rg version sample | head -1", "fixturecli inspect | head -1", '
                          '"date -Is", "rg -n \'version|push\' *.txt | head -1", "wc -l scripts/tests/*.mjs", '
                          '"node --test scripts/tests/sample*.test.mjs | tail -1", '
                          '"python3 - <<\\u0027PY\\u0027\\nprint(1)\\nPY"].includes')
    (project / "sample").write_text("version: 1\n")
    (project / "sample.txt").write_text("version: 1\n")
    tests = project / "scripts/tests"
    tests.mkdir(parents=True)
    (tests / "sample.test.mjs").write_text("import test from 'node:test'; test('sample',()=>{})\n")
    # Use a harmless real executable with a new name, entirely inside the fixture.
    binary = project / "fixturecli"
    binary.write_text("#!/bin/sh\necho ran >> runs\n")
    binary.chmod(0o700)
    probe = probe.replace('tool:"shell",\n            id:"admission-call"', 'tool:action,\n            id:"admission-call"')
    assert "tool:action,\n            id:" in probe
    probe = probe.replace('input:{command:resource}})', '''input:{command:resource}})
          await ctx.permission.assert({sessionID, agent:"build", action, resources:["*"], save:["*"],
            source:{type:"tool",id:"admission-call",messageID:"admission-message"}})''')
    probe = probe.replace('        log("allow")', '''        if (action.startsWith("narta-agent_")) {
          const method = (await ctx.tool.list()).find(item=>item.id===action)
          if (!method) throw Error("Missing MCP method: "+action)
          const result = await method.execute({}, {sessionID, agent:"build", id:crypto.randomUUID(),
            messageID:"probe-message", progress:async()=>{}, signal:new AbortController().signal})
          if (!JSON.stringify(result.content).includes("fixture:"+action.slice(12))) throw Error("Incorrect MCP result")
        }
        log("allow")''')
    (plugin / "server.mjs").write_text(probe)
    layers = project / ".muagba/defaults/permissions"
    (layers / "roles").mkdir(parents=True)
    for file in ("base.yaml", "roles/build.yaml"):
        shutil.copyfile(repo / "src/permissions/defaults" / file, layers / file)
    (project / ".muagba/permissions").mkdir()
    (project / ".muagba/permissions/base.yaml").write_text("version: 1\n")
    template = (repo / "template/opencode.jsonc").read_text()
    mcp = live["MCP"].replace('{"name": "read",', '{"name": name,').replace(
        '"type": "object"}}]}', '"type": "object"}} for name in ' + repr(reads + ("update_task", "read")) + ']}')
    mcp = mcp.replace('    print(json.dumps', '''    if request["method"] == "tools/call":
        name = request["params"]["name"]
        with open("mcp-calls", "a") as out:
            print(name, file=out)
        result = {"content": [{"type":"text", "text":"fixture:"+name}]}
    print(json.dumps''')
    (project / "fixture.py").write_text(mcp)
    settings = {"plugins": [str(plugin)], "mcp": {"servers": {
        name: {"type": "local", "command": ["python3", str(project / "fixture.py"), name]}
        for name in ("fixture", "narta-agent")}}}
    (project / "opencode.jsonc").write_text(json.dumps(settings)[:-1] + ",\n" +
                                           template[template.index('"permissions"'):template.index('  ],')+3] + "}")
    if sample:
        prepare(repo, project, root)
    for run in range(2):
        with live["serve"](project, root / str(run), "day", register=True, bin_dir=project) as api:
            session = api("POST", "session", {"location": {"directory": str(project)}})
            sid = session["id"]
            live["wait"](lambda: {"fixture", "narta-agent"} <= {
                x["name"] for x in api("GET", "mcp") if x["status"]["status"] == "connected"}, "fixture MCP")
            path = f"permission/saved?projectID={session['projectID']}"
            if sample and not run:
                assert not api("GET", path)
                home = root / "0/.config/opencode"
                home.mkdir(parents=True, exist_ok=True)
                (home / "opencode.jsonc").write_text('{"plugins":["muagba-opencode"]}')
                failed = []
                for number, command in sample.items():
                    try:
                        check("shell", command)
                    except AssertionError as error:
                        failed.append(number)
                        print("FAIL", number, str(error)[:160])
                    else:
                        print("PASS", number, "0 prompts")
                assert not failed, failed
                assert (project / "gh-calls").read_text().splitlines() == ["user", "list", "rate_limit"]
                assert subprocess.check_output(["git", "rev-list", "--count", "HEAD"], cwd=project).strip() == b"3"
                # Only query the native permission boundary. Never execute
                # interpreters or approve an argument from the transcript.
                for number, script in scripts.items():
                    check("shell", script, "reject", admission=False)
                    print("ASK", number, "native policy only:", exceptions[number])
                for number, resource in remaining.items():
                    action = {86: "muagba_route", 164: "muagba_run", 165: "muagba_criteria",
                              171: "muagba_criteria", 174: "opencode_worktree_list"}.get(number, "shell")
                    if number in (86, 174):
                        check(action, "*")
                        print("ALLOW", number, "permission boundary")
                    else:
                        check(action, resource if action == "shell" else "*", "reject", admission=False)
                        print("ASK", number, "native policy only:", exceptions[number])
                for number, action in mcp_rows.items():
                    assert action.removeprefix("narta-agent_") in reads
                    check(action, "*")
                    print("PASS", number, "MCP")
            check("shell", "rg version sample")
            check("shell", "rg version sample | head -1")
            check("shell", "date -Is")
            check("shell", "diff -u .env.example .env", "reject", admission=False)
            check("shell", "diff -u .env first.sh second.sh", "reject", admission=False)
            for diagnostic in ("date -Is", "gh api user --jq '.login'", "gh api rate_limit --jq .rate.remaining",
                               "opencode --version", ".venv/bin/python --version"):
                check("shell", diagnostic, admission=False)
                check("shell", diagnostic + " -X POST", "reject", admission=False)
            check("shell", "rg -n 'version|push' *.txt | head -1")
            check("shell", "wc -l scripts/tests/*.mjs")
            check("shell", "node --test scripts/tests/sample*.test.mjs | tail -1")
            for operation in reads:
                check("narta-agent_" + operation, "*")
            check("narta-agent_update_task", "*", "reject")
            expected = [action.removeprefix("narta-agent_") for action in mcp_rows.values()]
            assert (project / "mcp-calls").read_text().splitlines() == expected + list(reads) * (run + 1)
            check("shell", "python3 - <<'PY'\nprint(1)\nPY", "reject")
            if not run:
                check("shell", "fixturecli inspect | head -1", "reject")
            if not run:
                for answer in ("reject", "once", "always"):
                    check("shell", "fixturecli inspect", answer)
                    check("shell", "git version", answer)
                    check("fixture_read", "*", answer)
                    if answer != "always":
                        assert not api("GET", path)
            assert {(r["action"], r["resource"]) for r in api("GET", path)} == {
                ("fixture_read", "*"), ("shell", "fixturecli *"), ("shell", "git version *")}
            check("shell", "fixturecli list")
            check("shell", "git version")
            check("shell", "git help -a", "reject")
            check("fixture_read", "*")
            check("shell", "fixturecli2 list", "reject")
            config = root / str(run) / "state/muagba" / session["projectID"] / "permissions.local.json"
            assert not config.exists()
            assert (project / "runs").read_text() == "ran\n" * (3 + run)
            if run:
                for rule in api("GET", path):
                    api("DELETE", "permission/saved/" + rule["id"])
                check("shell", "fixturecli list", "reject")
                check("shell", "git version", "reject")
                check("fixture_read", "*", "reject")
                assert not config.exists()
