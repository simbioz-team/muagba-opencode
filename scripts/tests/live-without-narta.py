"""Isolated OpenCode: clean project, two local MCP doubles, then disconnected."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import runpy
import subprocess
import tempfile
from threading import Thread
from urllib.parse import urlencode

repo = Path(os.environ.get("MUAGBA_TEST_ROOT", Path(__file__).resolve().parents[2])).resolve()
live = runpy.run_path(str(Path(__file__).with_name("live-connection-permissions.py")))
wait = live["wait"]


class Model(BaseHTTPRequestHandler):
    """Deterministic responses, no remote model or credentials."""
    def log_message(self, *_):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        writer = any("local/implementation:" in str(m["content"]) for m in request["messages"]
                     if m["role"] == "user")
        if writer and request.get("tools"):
            # Supply an actual Git artifact before the simulated model answers.
            tree = self.server.project / ".opencode/worktrees/fix-local"
            if not (tree / "result.txt").exists():
                (tree / "result.txt").write_text("fixture\n")
                subprocess.run(["git", "add", "result.txt"], cwd=tree, check=True)
                subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=t@t",
                                "commit", "-qm", "result"], cwd=tree, check=True)
        delta = {"role": "assistant", "content": getattr(self.server, "answer", "fixture evidence")}
        review = any("local/review:" in str(m["content"]) for m in request["messages"]
                     if m["role"] == "user")
        if (review and self.server.managed and request.get("tools")
                and not any(m["role"] == "tool" for m in request["messages"])):
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "missing-read",
                     "type": "function", "function": {"name": "read",
                     "arguments": json.dumps({"path": "missing-q159.txt"})}}]}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for data in [
            {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if "tool_calls" in delta else "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 40, "completion_tokens": 8, "total_tokens": 48}},
        ]:
            data.update(id="chatcmpl-fixture", object="chat.completion.chunk", created=1, model="test")
            self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


def coordinator_messages(api, project, sender, model, base):
    """Two primary sessions in separate worktrees, with a local model only."""
    targets = {}
    scopes = {}
    trees = {}

    def invoke(sid, tree, **body):
        file = tree / "result.json"
        file.unlink(missing_ok=True)
        api("POST", f"session/{sid}/command", {"name": "probe-run", "text": json.dumps(body)})
        wait(file.exists, body["action"])
        return json.loads(file.read_text())

    for task in ("T-1", "T-2"):
        tree = project / ".opencode/worktrees" / task
        # Use the verified implementation commit: its result.txt satisfies the Stop gate.
        subprocess.run(["git", "worktree", "add", "-q", "--detach", tree, base], cwd=project, check=True)
        trees[task] = tree
        sid = api("POST", "session", {"location": {"directory": str(tree)}})["id"]
        targets[task] = sid
        scopes[task] = dict(task=task, assignment="job", run="one")
        query = "?" + urlencode({"location[directory]": str(tree)})
        wait(lambda: any(c["name"] == "probe-run" for c in api("GET", "command" + query)), "probe")
        plan = invoke(sid, tree, action="plan", **scopes[task],
                      steps=[dict(id="read", title="Example", kind="lookup", risk=[])])
        assert plan.get("managed") and plan["coordinator"] == sid, plan

    grant = project / ".muagba/local/coordinators.yaml"
    grant.parent.mkdir(exist_ok=True)
    grant.write_text(json.dumps(dict(sender=sender, targets=targets)))
    grant.chmod(0o600)
    for task, sid in targets.items():
        model.answer = "received " + task
        result = invoke(sender, project, action="message", prompt="marker " + task, **scopes[task])
        assert result.get("state") == "sent" and result["sessionID"] == sid, result
        wait(lambda: api("GET", "session/" + sid).get("outcome") == "succeeded", task)
        history = api("GET", "session/" + sid + "/context")
        commands = [m for m in history if m["type"] == "user"]
        assert len(commands) == 1 and commands[0]["id"] == result["dispatch"], commands
        assert commands[0]["text"].endswith("marker " + task), commands
        assert any(p.get("text") == model.answer for m in history if m["type"] == "assistant"
                   for p in m["content"]), history
        state = invoke(sid, trees[task], action="status", **scopes[task])
        assert state["coordinator"] == sid and state["steps"][0]["attempts"] == [], state
    grant.unlink()
    denied = invoke(sender, project, action="message", prompt="revoked", **scopes["T-1"])
    assert "coordinators.yaml" in denied["error"], denied
    for sid in targets.values():
        assert len([m for m in api("GET", "session/" + sid + "/context") if m["type"] == "user"]) == 1
    print("PASS managed messages to two primary sessions and revocation")


def local_run(project, home, port, model):
    probe = project / "probe"
    probe.mkdir()
    (probe / "package.json").write_text('{"name":"local-probe","type":"module","exports":"./server.mjs"}')
    (probe / "server.mjs").write_text("""
import {writeFileSync} from "node:fs"
export default {id:"local.probe", async setup(ctx) {
  await ctx.command.transform(editor=>editor.add({
    name:"probe-run",description:"Exercise the registered local planner",
    execute:async ({sessionID,prompt})=>{
      let result
      try {
        const name=JSON.parse(prompt.text).action==="criteria"?"muagba_criteria":"muagba_run"
        const run=(await ctx.tool.list()).find(t=>t.id===name)
        result=(await run.execute(JSON.parse(prompt.text),{sessionID,agent:"build"})).content
      } catch(e) { result=JSON.stringify({error:String(e)}) }
      writeFileSync(ctx.location.directory+"/result.json",result)
    }
  }))
}}
""")
    (project / "opencode.jsonc").write_text(json.dumps({
        "worktree": {"directory": ".opencode/worktrees"},
        "plugins": [str(repo), str(probe)], "model": "fixture/test", "smallModel": "fixture/test",
        "providers": {"fixture": {"name": "Fixture", "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"apiKey": "fixture", "baseURL": f"http://127.0.0.1:{port}/v1"},
            "models": {"test": {"name": "Fixture", "limit": {"context": 64000, "output": 4096}}}}},
    }))
    routing = project / ".opencode/routing.json"
    if model.managed:
        config = project / ".muagba/orchestration/config.yaml"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text("managed: true\n")
    routing.parent.mkdir(exist_ok=True)
    routing.write_text(json.dumps({"version": 1, "profiles": {
        name: {"normal": ["fixture/test"]} for name in ("standard", "advanced")}}))
    (project / ".opencode/check.sh").write_text('grep -qx fixture result.txt\n')
    (project / ".gitignore").write_bytes((repo / "template/.gitignore").read_bytes())
    subprocess.run(["git", "add", ".opencode/check.sh", ".gitignore"], cwd=project, check=True)
    subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=t@t", "commit", "-qm", "gate"],
                   cwd=project, check=True)
    with live["serve"](project, home, "day", register=True) as api:
        sid = api("POST", "session", {"location": {"directory": str(project)}})["id"]
        query = "?" + urlencode({"location[directory]": str(project)})
        wait(lambda: any(c["name"] == "probe-run" for c in api("GET", "command" + query)), "probe")
        assert not api("GET", "mcp" + query)

        def run(action, **kwargs):
            file = project / "result.json"
            file.unlink(missing_ok=True)
            body = dict(action=action, task="local", assignment="test", run="fixture", **kwargs)
            api("POST", f"session/{sid}/command", {"name": "probe-run", "text": json.dumps(body)})
            wait(file.exists, action)
            result = json.loads(file.read_text())
            assert "error" not in result, result
            return result

        kinds = ["implementation", "review", "acceptance"]
        steps = [{"id": name, "kind": name, "risk": [], "title": name,
                  "needs": kinds[max(i-1, 0):i]} for i, name in enumerate(kinds)]
        steps[0]["resources"] = ["result.txt"]
        run("plan", steps=steps)
        base = "HEAD"
        directories = {project}
        for index, step in enumerate(steps):
            if step["id"] == "acceptance":
                params = dict(worktree="fix-local", independent=True, local=[
                    dict(id="file", statement="Result exists", verification_method="read")])
                revision = run("criteria", **params)["revision"]
                model.answer = f"{revision}\nfile: pass: read: fixture"
            branch = {"branch": "fix/local"} if not index else {}
            job = run("dispatch", step=step["id"], base=base, prompt="Return fixture evidence", **branch)
            directory = Path(job["directory"])
            assert directory not in directories
            directories.add(directory)
            worker = "session/" + job["sessionID"]
            try:
                outcome = wait(lambda: api("GET", worker).get("outcome"), step["id"])
            except AssertionError:
                print(api("GET", worker), api("GET", worker + "/permission"))
                raise
            assert outcome == "succeeded", outcome
            if model.managed and step["id"] == "review":
                messages = api("GET", worker + "/message")
                assert any(p.get("name") == "read" and p["state"]["status"] == "error"
                           for m in messages for p in m.get("content", [])), "missing Q-159 failure"
            result = run("resume")
            attempt = result["steps"][index]["attempts"][0]
            assert attempt["status"] == "checking", attempt
            if model.managed and step["id"] == "review":
                assert result["managed"] and attempt["dispatches"][0]["state"] == "answered"
                print("PASS Q-159 managed review after read error and resume")
            if not index:
                assert attempt["gate"] == "pass", attempt
                base = attempt["head"]
            assert attempt["head"] == base and (directory / "result.txt").read_text() == "fixture\n"
            run("accept", step=step["id"], attempt=1, evidence="Fixture answered")
        report = run("report", summary={"done": "Local run", "checked": "Three sessions"})
        assert report["complete"] and "narta" not in report, report
        row = dict(id="file", revision=revision, step="acceptance", result="pass",
                   method="read", evidence="fixture")
        checked = run("criteria", results=[row], **params)
        assert checked["ready"], checked
        row["evidence"] = "coordinator invented"
        assert not run("criteria", results=[row], **params)["ready"]
        run("close")
        print("PASS local implementation, gate, review and acceptance")
        if model.managed:
            coordinator_messages(api, project, sid, model, base)


def check(project, home, mode, connected):
    servers = {name: {"type": "local", "command": ["python3", str(project / "fixture.py")]}
               for name in ("narta", "narta-agent")} if connected else {}
    settings = {"plugins": [str(repo)]}
    if servers:
        settings["mcp"] = {"servers": servers}
    template = (repo / "template/opencode.jsonc").read_text()
    (project / "opencode.jsonc").write_text(json.dumps(settings)[:-1] + "," + template.split("{", 1)[1])
    query = "?" + urlencode({"location[directory]": str(project)})
    with live["serve"](project, home, mode) as api:
        session = api("POST", "session", {"location": {"directory": str(project)}})
        path = "session/" + session["id"]
        wait(lambda: any(p.get("id") == "muagba.base" and p["state"]["status"] == "active"
                         for p in api("GET", "plugin" + query)), "MUAGBA activation")
        if connected:
            wait(lambda: {m["name"] for m in api("GET", "mcp" + query)
                          if m["status"]["status"] == "connected"} == set(servers), "MCP doubles")
        else:
            assert not api("GET", "mcp" + query)
        roles = {a["name"] for a in api("GET", "agent" + query)}
        assert {"implementer", "reviewer", "acceptance"} <= roles
        commands = {c["name"] for c in api("GET", "command" + query)}
        assert {"muagba-base/" + name for name in ("run", "cost", "permissions-update")} <= commands
        for action, resource, expected in [
            ("shell", "git status", "allow"), ("read", "README.md", "allow"),
            ("read", ".env", "deny"), ("shell", "git push --no-verify origin work", "deny"),
            ("shell", "fixturecli inspect", "ask" if mode == "day" else "deny"),
        ]:
            reply = api("POST", path + "/permission", {
                "action": action, "agent": "build", "resources": [resource]})
            assert reply["effect"] == expected, (resource, reply)
            if expected == "ask":
                api("POST", path + "/permission/" + reply["id"] + "/reply", {"decision": "reject"})
        assert not api("GET", path + "/permission")
        if mode == "day":
            api("POST", path + "/command", {"name": "muagba-base/permissions-update", "text": "check"})
            report = wait(lambda: next((e["payload"]["text"] for e in api("GET", path + "/inbox")
                          if e["type"] == "synthetic" and e["payload"].get("description") == "Обновление MUAGBA"),
                          None), "update report")
            assert "managed требует подтверждённой маршрутизации" in report, report[:400]
        print("PASS", mode, list(servers))
        return session["projectID"]


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    project = root / "project"
    subprocess.run(["git", "init", "-q", project], check=True)
    subprocess.run(["git", "-C", project, "-c", "user.name=test", "-c", "user.email=t@t",
                    "commit", "-qm", "test", "--allow-empty"], check=True)
    (project / "fixture.py").write_text(live["MCP"])
    policy = project / ".muagba/permissions/base.yaml"
    policy.parent.mkdir(parents=True)
    policy.write_text('version: 1\nallow:\n  - shell: "git status"\n')
    ids = [check(project, root / str(i), mode, connected)
           for i, (mode, connected) in enumerate([
               ("day", False), ("day", True), ("day", False), ("night", False)])]
    assert len(set(ids)) == 1
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        model.project = project
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            model.managed = False
            local_run(project, root / "local", model.server_port, model)
            model.managed = True
            model.answer = "fixture evidence"
            model.project = root / "managed"
            subprocess.run(["git", "init", "-q", model.project], check=True)
            local_run(model.project, root / "managed-home", model.server_port, model)
        finally:
            model.shutdown()
