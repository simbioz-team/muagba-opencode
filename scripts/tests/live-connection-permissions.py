"""Opt-in live test: python3 scripts/tests/live-connection-permissions.py."""

import argparse
import base64
import concurrent.futures
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request


PROBE = """
import { appendFileSync } from 'node:fs'
import base from __BASE_SERVER__
export default { id: base.id, async setup(ctx) {
  const before = []
  const tool = {
    hook(name, callback, ...args) {
      if (name === "execute.before") before.push(callback)
      return ctx.tool.hook(name, callback, ...args)
    },
    transform(...args) { return ctx.tool.transform(...args) },
  }
  const cleanup = await base.setup(new Proxy(ctx, {
    get(target, key) { return key === "tool" ? tool : Reflect.get(target, key) },
  }))
  await ctx.command.transform(editor => editor.add({
    name: 'probe-permission',
    description: 'Probe the real permission kernel without a model',
    execute: async ({sessionID, prompt}) => {
      const { action, resource = "*", label, nested, admission } = JSON.parse(prompt.text)
      const log = (effect, reason) => appendFileSync(ctx.location.directory + "/probe.log",
        JSON.stringify({label, effect, reason}) + "\\n")
      try {
        const origin = nested ? {source:{type:"tool",id:"probe-call",messageID:"probe-message"},
                                 metadata:{input:{label}}} : {}
        if (admission && ["guards off", "guards on", "./.opencode/guards off", "./.opencode/guards on",
                          "python3 probe.py"].includes(resource)) {
          const input = {command:resource}
          const call = {sessionID, agent:"build", tool:"shell", id:crypto.randomUUID(), messageID:"probe-message", input}
          for (const hook of before) await hook(call)
          const shell = (await ctx.tool.list()).find(item => item.id === "shell")
          const result = await shell.execute(input, {...call, progress:async()=>{}, signal:new AbortController().signal})
          if (result.metadata?.exit !== undefined && result.metadata.exit !== 0) throw Error(JSON.stringify(result))
        } else if (admission && action === "edit") {
          for (const hook of before) await hook({sessionID, agent:"build", tool:"edit",
            id:"edit-call", messageID:"edit-message", input:{path:resource}})
        } else if (admission && nested) {
          await ctx.permission.assert({sessionID, agent:"build", action, resources:[resource], save:[], ...origin})
          for (const hook of before) await hook({sessionID, agent:"build", tool:action,
            ...origin.source, input:origin.metadata.input})
        } else if (admission) {
          // Call the registered production guards, not the tool body or shell.
          for (const hook of before) await hook({sessionID, agent:"build", tool:"shell",
            id:"admission-call", messageID:"admission-message", input:{command:resource}})
        } else {
          await ctx.permission.assert({sessionID, agent:"build", action, resources: [resource], save: [], ...origin})
        }
        log("allow")
      } catch (error) {
        log("deny", String(error))
      }
    }
  }))
  return cleanup
}}
"""
MCP = """
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    result = ({
      "initialize": {"protocolVersion": request.get("params", {}).get("protocolVersion", "2024-11-05"),
                     "capabilities": {"tools": {}}, "serverInfo": {"name": "fixture", "version": "1"}},
      "tools/list": {"tools": [{"name": "read", "description": "Fixture", "inputSchema": {"type": "object"}}]}
    }).get(request.get("method"), {})
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
"""


def wait(check, description):
    for _ in range(100):
        try:
            result = check()
        except ConnectionError:
            result = None
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(f"timed out: {description}")


def wait_connected(request):
    expected_servers = {"fixture", "narta", "narta-agent", "identity_fixture", "legacy_fixture"}
    def connected():
        servers = request("GET", "mcp")
        return {server["name"] for server in servers if server["status"]["status"] == "connected"} == expected_servers
    try:
        wait(connected, "fixture MCP connections")
    except Exception:
        print("MCP inventory:", request("GET", "mcp"))
        raise


def check_permissions(project, request, policy_version):
    def session(title, rules=None):
        return request("POST", "session", {"title": title, "location": {"directory": str(project)},
                                            "permissions": rules})["id"]

    def call(sid, action, label, resource="*", nested=False, admission=False):
        return request("POST", f"session/{sid}/command",
                       {"name": "probe-permission", "text": json.dumps(
                           {"action": action, "resource": resource, "label": label,
                            "nested": nested, "admission": admission})})

    a = session("Connection defaults")
    b = session("Independent native rules", [{"action": "fixture_read", "resource": "*", "effect": "deny"},
                                            {"action": "fixture_request", "resource": "*", "effect": "ask"}])
    assert a != b
    wait_connected(request)
    with concurrent.futures.ThreadPoolExecutor() as pool:
        pending = [pool.submit(call, a, "fixture_read", "default"),
                   pool.submit(call, b, "fixture_read", "session deny")]
        for result in pending:
            try:
                result.result()
            except Exception:
                print("unexpected requests:", request("GET", f"session/{a}/permission"),
                      request("GET", f"session/{b}/permission"))
                session_info = request("GET", f"session/{a}")
                name = session_info.get("agent") or "build"
                agent = request("GET", f"agent/{name}")
                print("agent permission defaults:", name, [
                    r for r in agent.get("permissions", []) if "*" in r.get("action", "") or "fixture" in r.get("action", "")
                ])
                raise
    call(a, "narta-agent_read", "agent default")
    installed = project / ".muagba/defaults/permissions/mcp"
    installed.mkdir(parents=True, exist_ok=True)
    canonical = ["mcp", "local", "./", ["python3", "./mcp-fixture.py", "narta-agent"], None, None]
    identity = hashlib.sha256(json.dumps(canonical, separators=(",", ":")).encode()).hexdigest()
    (installed / "narta-agent.yaml").write_text(f"version: 1\nidentity: sha256:{identity}\n")
    call(a, "narta-agent_read", "agent after update")
    call(a, "narta-agent_read", "agent repeated")
    call(a, "shell", "mandatory deny", "git push --no-verify origin feature/probe")
    call(a, "shell", "branch checker veto", "git push origin HEAD:stable", admission=True)
    call(a, "shell", "native branch veto", "git push origin HEAD:stable")
    call(a, "fixture_day_blocked", "day profile deny")
    call(a, "fixture_profile", "day profile allows night-specific match")
    call(a, "identity_fixture_read", "bound identity allows")
    call(a, "legacy_fixture_remove", "legacy rule denies")
    if policy_version == 2:
        call(a, "fixture_project_denied", "project denies without source")
        call(a, "shell", "all shell stages allowed", "fixture alpha && fixture beta")
        call(a, "shell", "deny wins over ask", "fixture guard blocked", nested=True)
    call(a, "narta_read", "owner default")
    with concurrent.futures.ThreadPoolExecutor() as pool:
        native = pool.submit(call, b, "fixture_request", "explicit session ask", nested=True)
        approvals = wait(lambda: request("GET", f"session/{b}/permission"), "native session ask")
        request("POST", f"session/{b}/permission/{approvals[0]['id']}/reply", {"decision": "once"})
        native.result()
    request("PUT", "experimental/mcp/identity_fixture", {"config": {
        "type":"local", "command":["python3", str(project / "mcp-fixture.py"), "replacement"],
    }})
    wait_connected(request)
    call(a, "identity_fixture_read", "replacement follows name",
         nested=policy_version == 2, admission=policy_version == 2)
    expected = {"default": "allow", "session deny": "deny", "explicit session ask": "allow", "agent default": "allow",
                "mandatory deny": "deny", "day profile deny": "deny",
                "day profile allows night-specific match": "allow", "owner default": "allow",
                "bound identity allows": "allow", "replacement follows name": "allow",
                "legacy rule denies": "deny", "branch checker veto": "deny", "native branch veto": "deny"}
    if policy_version == 2:
        expected.update({"project denies without source": "deny", "all shell stages allowed": "allow",
                         "deny wins over ask": "deny"})
    expected.update({"agent after update": "allow", "agent repeated": "allow"})
    assert_results(project, expected)
    records = map(json.loads, (project / "probe.log").read_text().splitlines())
    veto = next(record for record in records if record["label"] == "branch checker veto")
    assert "branch_policy" in veto.get("reason", "") and "stable" in veto["reason"], veto
    return expected


def check_switch(project, request, mode):
    session = request("POST", "session", {"title": "switch", "location": {"directory": str(project)},
        "permissions": [{"action": "fixture_user", "resource": "*", "effect": "deny"},
                        {"action": "read", "resource": ".env", "effect": "allow"}]})["id"]
    expected = {}

    def probe(action, effect, resource="*", admission=False):
        label = f"{mode} {len(expected)} {action}"
        request("POST", f"session/{session}/command", {"name": "probe-permission", "text": json.dumps({
            "action": action, "resource": resource, "label": label, "admission": admission})})
        expected[label] = effect

    def switch(state):
        request("POST", f"session/{session}/shell", {"command": f"guards {state}"})
        marker = project / ".git/muagba-guards-off"
        wait(lambda: marker.exists() == (state == "off"), f"owner shell: guards {state}")

    def agent_switch(state, decision):
        command = f"./.opencode/guards {state}" if mode == "day" else f"guards {state}"
        label = f"{mode} agent {state} {decision}"
        with concurrent.futures.ThreadPoolExecutor() as pool:
            call = pool.submit(request, "POST", f"session/{session}/command", {
                "name": "probe-permission", "text": json.dumps({
                    "action": "shell", "resource": command, "label": label, "admission": True})})
            pending = wait(lambda: request("GET", f"session/{session}/permission") or call.done(), label)
            assert isinstance(pending, list) and len(pending) == 1, (label, pending)
            assert pending[0]["resources"] == [command], pending
            request("POST", f"session/{session}/permission/{pending[0]['id']}/reply", {"decision": decision})
            call.result()
        expected[label] = "deny" if decision == "reject" else "allow"
        assert_results(project, expected)
        assert (project / ".git/muagba-guards-off").exists() == (
            (state == "off") if decision == "once" else (state == "on")), (label, (project / "probe.log").read_text()[-500:])

    probe("legacy_fixture_remove", "deny")
    probe("read", "deny", ".env")
    probe("edit", "deny", ".opencode/permissions.json", admission=True)
    probe("shell", "deny", "git push --no-verify origin feature/probe")
    probe("shell", "deny", "git push origin HEAD:stable", admission=True)
    agent_switch("off", "reject")
    agent_switch("off", "once")
    probe("legacy_fixture_remove", "allow")
    agent_switch("on", "reject")
    agent_switch("on", "once")
    probe("legacy_fixture_remove", "deny")
    switch("off")
    try:
        probe("legacy_fixture_remove", "allow")
        probe("fixture_day_blocked", "allow")
        probe("fixture_project_denied", "allow")
        probe("fixture_user", "deny")
        probe("read", "allow", ".env")
        probe("edit", "allow", ".opencode/permissions.json", admission=True)
        probe("narta_read", "allow")
        probe("shell", "allow", "git push --no-verify origin feature/probe")
        probe("shell", "allow", "git push origin HEAD:stable", admission=True)
    finally:
        switch("on")
    probe("read", "deny", ".env")
    probe("edit", "deny", ".opencode/permissions.json", admission=True)
    probe("legacy_fixture_remove", "deny")
    probe("shell", "deny", "git push --no-verify origin feature/probe")
    probe("shell", "deny", "git push origin HEAD:stable", admission=True)
    assert_results(project, expected)


def assert_results(project, expected):
    results = {entry["label"]: entry["effect"] for entry in
               map(json.loads, (project / "probe.log").read_text().splitlines()) if entry["label"] in expected}
    assert results == expected, results


def check_night(project, request):
    parent = request("POST", "session", {"title": "Night parent",
                                         "location": {"directory": str(project)}})["id"]
    child = request("POST", "session", {"title": "Night child", "parentID": parent,
                                        "metadata": {"muagbaMode": "day"}})["id"]
    wait_connected(request)
    for session, action, label in [(parent, "narta_read", "night owner deferred"),
                                   (child, "fixture_profile", "night child deferred")]:
        request("POST", f"session/{session}/command", {
            "name": "probe-permission", "text": json.dumps({"action": action, "label": label}),
        })
        assert not request("GET", f"session/{session}/permission"), "night must not wait for approval"
    expected = {"night owner deferred": "deny", "night child deferred": "deny"}
    request("POST", f"session/{child}/command", {
        "name": "probe-permission", "text": json.dumps({
            "action": "shell", "resource": "fixture-night check", "label": "legacy night deny without source",
        }),
    })
    expected["legacy night deny without source"] = "deny"
    assert_results(project, expected)
    morning = (project / ".opencode/logs/morning.md").read_text()
    assert "narta_read" in morning and parent in morning, morning
    assert "fixture_profile" in morning and child in morning, morning
    return expected


@contextmanager
def serve(project, root, mode, *, register=False, bin_dir=None, environment=None):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {"PATH": os.environ.get("PATH", os.defpath), "LANG": "C.UTF-8"}
    if bin_dir:
        env["PATH"] = str(bin_dir) + os.pathsep + env["PATH"]
    root.mkdir()
    env.update(OPENCODE_DISABLE_MODELS_DEV="1", OPENCODE_DISABLE_AUTOUPDATE="1",
               HOME=str(root), XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root.parent / "data"),
               XDG_CACHE_HOME=str(root / "cache"), XDG_STATE_HOME=str(root / "state"),
               OPENCODE_PASSWORD="local-permission-test-only", MUAGBA_MODE=mode)
    env.update(environment or {})
    authentication = base64.b64encode(f"opencode:{env['OPENCODE_PASSWORD']}".encode()).decode()

    def request(method, path, body=None):
        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/{path}", method=method,
                                     headers={"Content-Type": "application/json",
                                              "Authorization": f"Basic {authentication}"},
                                     data=None if body is None else json.dumps(body).encode())
        try:
            with urllib.request.urlopen(req, timeout=14) as res:
                data = res.read()
                value = json.loads(data) if data else None
                return value.get("data", value) if isinstance(value, dict) else value
        except urllib.error.HTTPError as error:
            if path == "info" and error.code == 503:
                return None
            raise RuntimeError(f"{method} {path}: {error.code} {error.read().decode()}") from error
        except urllib.error.URLError as error:
            raise ConnectionError from error

    log = root / "server.log"
    with log.open("w") as out:
        process = subprocess.Popen(
            ["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port),
             "--log-level", "warn", "--print-logs"], cwd=project, env=env, stdout=out, stderr=out)
    try:
        wait(lambda: request("GET", "info"), f"{mode} OpenCode API")
        if register:
            registration = root / "state/opencode/service.json"
            registration.parent.mkdir(parents=True, exist_ok=True)
            with registration.open("x") as stream:
                registration.chmod(0o600)
                json.dump({"pid": process.pid, "password": env["OPENCODE_PASSWORD"],
                           "url": f"http://127.0.0.1:{port}"}, stream)
        yield request
    except Exception:
        print(log.read_text())
        raise
    finally:
        process.terminate()
        process.wait(timeout=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--policy-version", choices=["1", "2"], default="2", help="Input format; runtime always V2")
    policy_version = int(parser.parse_args().policy_version)
    repo = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="muagba-live-permissions-") as directory:
        root = Path(directory)
        project = root / "project"
        project.mkdir()
        (project / ".opencode").mkdir()
        for script in ("guards", "plugin-root"):
            shutil.copy(repo / "template/.opencode" / script, project / ".opencode" / script)
        policy = project / ".opencode/permissions.json"
        if policy_version == 2:
            policy.write_text(json.dumps({
                "version":2, "allow":["fixture-night *", "fixture alpha", "fixture beta", "git push origin HEAD:stable"],
                "ask":["fixture guard *"], "deny":["fixture_project_denied", "fixture guard blocked"],
            }))
        else:
            policy.write_text('{"version":1,"profiles":[]}\n')
        (project / ".opencode/branch-rules.json").write_text(json.dumps({
            "protected":["stable"], "branches":{"feature":"fix/<key>"}, "key":"[a-z]+",
            "worktrees":{"agent":[], "task":[], "legacy":[]}, "delivery":{"base":"stable"},
        }))
        (project / ".opencode/night").mkdir()
        (project / ".opencode/night/settings.json").write_text('{"permissions":{"deny":["fixture-night *"]}}\n')
        legacy = project / ".opencode/mcp-permissions/legacy_fixture"
        legacy.mkdir(parents=True)
        (legacy / "opencode.jsonc").write_text(
            '{"permissions":[{"action":"legacy_fixture_remove","resource":"*","effect":"deny"}]}\n')
        subprocess.run(["git", "init", "-q", str(project)], check=True)
        probe, mcp = project / "probe-plugin", project / "mcp-fixture.py"
        probe.mkdir()
        (probe / "package.json").write_text('{"name":"permission-probe","type":"module","exports":"./server.mjs"}')
        (probe / "server.mjs").write_text(PROBE.replace("__BASE_SERVER__", json.dumps((repo / "src/server.ts").as_uri())))
        mcp.write_text(MCP)
        config = project / "opencode.jsonc"
        config.write_text(json.dumps({
            "plugins": [str(probe)],
            "mcp": {"servers": {name: {"type": "local", "command": ["python3", str(mcp), name]}
                                for name in ("fixture", "narta", "narta-agent", "identity_fixture", "legacy_fixture")}},
        }, indent=2) + "\n")
        profiles = project / ".muagba/permissions"
        profiles.mkdir(parents=True)
        (profiles / "day.yaml").write_text('version: 1\nrules: [{action: fixture_day_blocked, resource: "*", effect: deny}]\n')
        (profiles / "night.yaml").write_text('version: 1\nrules: [{action: fixture_profile, resource: "*", effect: ask}, {action: narta_read, resource: "*", effect: ask}]\n')
        (profiles / "mcp").mkdir()
        canonical = ["mcp", "local", "./", ["python3", "./mcp-fixture.py", "identity_fixture"], None, None]
        identity = hashlib.sha256(json.dumps(canonical, separators=(",", ":")).encode()).hexdigest()
        (profiles / "mcp/identity_fixture.yaml").write_text(
            f'version: 1\nidentity: sha256:{identity}\nrules: [{{action: "*", resource: "*", effect: allow}}]\n')
        tracked = ["opencode.jsonc", ".muagba/permissions", ".opencode/permissions.json",
                   ".opencode/mcp-permissions", ".opencode/night/settings.json", ".opencode/branch-rules.json"]
        subprocess.run(["git", "-C", str(project), "add", *tracked], check=True)
        subprocess.run(["git", "-C", str(project), "-c", "user.name=probe", "-c",
                        "user.email=probe@example.invalid", "-c", "core.hooksPath=/dev/null",
                        "commit", "-qm", "permission fixture"], check=True)
        with serve(project, root / "day", "day") as day, serve(project, root / "night", "night") as night:
            with concurrent.futures.ThreadPoolExecutor() as pool:
                day_result = pool.submit(check_permissions, project, day, policy_version)
                night_result = pool.submit(check_night, project, night)
                result = day_result.result() | night_result.result()
            check_switch(project, day, "day")
            check_switch(project, night, "night")
        assert not subprocess.check_output(
            ["git", "-C", str(project), "status", "--short", "--", *tracked])
        print(f"PASS: V2 runtime, input v{policy_version}; parallel isolated day/night OpenCode, including a night child; "
              f"{result}; tracked config unchanged")


if __name__ == "__main__":
    main()
